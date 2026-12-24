from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field

from .database import required


class Model(BaseModel):
    model_config = ConfigDict(
        extra="forbid", str_strip_whitespace=True, str_min_length=1, allow_inf_nan=False
    )


class ProfileInfo(Model):
    name: str
    scope: str


class Reference(Model):
    profile_id: UUID
    number: int = Field(gt=0)


class Occurrence(Model):
    location: str
    actual: str
    quote: str | None = None


class RuleResult(Model):
    occurrences: list[Occurrence] = Field(default_factory=list)
    code: str
    status: Literal["manual", "ok", "error", "warning"]
    actual: str | None = None
    location: str | None = None
    explanation: str

    def details(self, rule):
        """Объединяет описание правила с результатом его проверки.

        Args:
            rule (Rule): Исходное правило с критерием и рекомендацией.

        Returns:
            dict: Данные правила и результат для отображения или выгрузки.
        """
        return {**rule.model_dump(), **self.model_dump()}


class Rule(Model):
    code: str = Field(pattern="^[A-Z][A-Z0-9_]{0,63}$")
    requirement: str
    section: str
    parameter: str
    criterion: str | float | list[str | float] | dict[Literal["min", "max"], float]
    severity: Literal["error", "warning"] = "error"
    automatable: bool = True
    enabled: bool = True
    advice: str

    def valid_type(self, parameters):
        """Проверяет, соответствует ли критерий типу параметра.

        Args:
            parameters (dict[str, bool]): Реестр параметров, где True отмечает числовые.

        Returns:
            bool: Поддерживается ли параметр и допустим ли тип критерия.
        """
        if self.parameter not in parameters:
            return False
        numeric = parameters[self.parameter]
        if isinstance(self.criterion, dict):
            return numeric
        choices = (
            self.criterion if isinstance(self.criterion, list) else [self.criterion]
        )
        return all(isinstance(x, float) == numeric for x in choices)

    def matches(self, value):
        """Сопоставляет фактическое значение с критерием правила.

        Args:
            value (str | float): Фактическое значение параметра.

        Returns:
            bool: Совпало ли значение, входит ли оно в список или лежит ли в диапазоне.
        """
        c = self.criterion
        if isinstance(c, dict):
            return c["min"] <= value <= c["max"]
        return value in c if isinstance(c, list) else value == c

    def manual(self, reason):
        """Помечает правило как требующее ручной проверки.

        Args:
            reason (str): Причина, по которой результат надо оценить вручную.

        Returns:
            RuleResult: Результат со статусом manual и пояснением.
        """
        return RuleResult(
            code=self.code, status="manual", explanation=reason + " Проверьте вручную."
        )

    def evaluate(self, data):
        """Оценивает правило по измерениям из документа.

        Args:
            data (Parameters | dict): Значения параметров с метками мест и доступными
                цитатами.

        Returns:
            RuleResult: Статус правила и список обнаруженных отклонений.
        """
        if not self.automatable:
            return self.manual("Нужна экспертная оценка.")
        samples = data.get(self.parameter, [])
        bad = [(loc, v) for loc, v in samples if v is not None and not self.matches(v)]
        if not bad and (not samples or any(v is None for _, v in samples)):
            return self.manual("Недостаточно данных или элемент отсутствует.")
        selected = bad or samples
        occurrences = [
            Occurrence(
                location=loc,
                actual=str(v),
                quote=data.excerpt(self.parameter, loc, v)
                if hasattr(data, "excerpt")
                else None,
            )
            for loc, v in bad
        ]
        return RuleResult(
            code=self.code,
            status=self.severity if bad else "ok",
            occurrences=occurrences,
            location=" · ".join(loc for loc, _ in selected[:8]),
            actual=" · ".join(str(v) for _, v in selected[:8]),
            explanation=f"Найдено отклонений: {len(bad)}."
            if bad
            else f"Требование выполнено. Проверено значений: {len(samples)}.",
        )


class ProfileVersion(Reference):
    state: str

    def args(self):
        """Собирает составной ключ версии для SQL-запросов.

        Returns:
            tuple[UUID, int]: Идентификатор профиля и номер версии.
        """
        return self.profile_id, self.number

    def expect(self, state):
        """Проверяет допустимость действия для текущего состояния версии.

        Args:
            state (str): Состояние, требуемое для операции.

        Returns:
            None: Если состояния расходятся, возникает ошибка HTTP 409.
        """
        if self.state != state:
            raise HTTPException(409, "Операция недоступна для этой версии")

    def rules(self, db):
        """Загружает правила, закреплённые за этой версией.

        Args:
            db (Connection): Открытое соединение с PostgreSQL.

        Returns:
            list[Rule]: Правила в порядке их кодов.
        """
        return [
            Rule(**r["spec"])
            for r in db.execute(
                "SELECT spec FROM rules WHERE profile_id=%s AND number=%s ORDER BY code",
                self.args(),
            )
        ]

    def setRules(self, db, rules):
        """Заменяет правила черновика и проверяет уникальность кодов.

        Args:
            db (Connection): Соединение в транзакции редактирования.
            rules (list[Rule]): Полный новый набор правил.

        Returns:
            None: Набор записывается в таблицу правил.
        """
        self.expect("draft")
        if len({r.code for r in rules}) != len(rules):
            raise HTTPException(422, "Коды правил должны быть уникальными")
        db.execute("DELETE FROM rules WHERE profile_id=%s AND number=%s", self.args())
        for r in rules:
            db.execute(
                "INSERT INTO rules VALUES(%s,%s,%s,%s)",
                (*self.args(), r.code, Jsonb(r.model_dump())),
            )

    def publish(self, db):
        """Проверяет настройки черновика и делает версию доступной для проверки.

        Args:
            db (Connection): Соединение в транзакции публикации.

        Returns:
            None: Состояние меняется на published при корректном наборе правил.
        """
        self.expect("draft")
        from .stu import PARAMETERS

        rules = self.rules(db)
        if not any(r.enabled for r in rules):
            raise HTTPException(422, "Включите хотя бы одно правило")
        for r in rules:
            c = r.criterion
            if (
                (r.automatable and not r.valid_type(PARAMETERS))
                or (isinstance(c, list) and not c)
                or (isinstance(c, dict) and (len(c) != 2 or c["min"] > c["max"]))
            ):
                raise HTTPException(422, "Проверьте параметр и критерий " + r.code)
        db.execute(
            "UPDATE profile_versions SET state='published' WHERE profile_id=%s AND number=%s",
            self.args(),
        )

    def archive(self, db):
        """Убирает опубликованную версию из списка вариантов для новых проверок.

        Args:
            db (Connection): Соединение в транзакции архивации.

        Returns:
            None: Состояние версии меняется на archived.
        """
        self.expect("published")
        db.execute(
            "UPDATE profile_versions SET state='archived' WHERE profile_id=%s AND number=%s",
            self.args(),
        )

    def deleteDraft(self, db):
        """Удаляет версию в состоянии черновика и все её правила.

        Args:
            db (Connection): Соединение в транзакции удаления.

        Returns:
            None: Записи черновика удаляются из PostgreSQL.
        """
        self.expect("draft")
        db.execute("DELETE FROM rules WHERE profile_id=%s AND number=%s", self.args())
        db.execute(
            "DELETE FROM profile_versions WHERE profile_id=%s AND number=%s",
            self.args(),
        )


class RequirementProfile(ProfileInfo):
    id: UUID

    def createDraft(self, db):
        """Блокирует профиль и выделяет следующий номер версии.

        Args:
            db (Connection): Соединение в транзакции создания черновика.

        Returns:
            ProfileVersion: Сохранённый черновик с присвоенным номером.
        """
        required(
            db.execute(
                "SELECT id FROM profiles WHERE id=%s FOR UPDATE", (self.id,)
            ).fetchone()
        )
        return ProfileVersion(
            **db.execute(
                "INSERT INTO profile_versions SELECT %s,coalesce(max(number),0)+1 FROM profile_versions WHERE profile_id=%s RETURNING *",
                (self.id, self.id),
            ).fetchone()
        )


def version(db, profile_id, number, edit=False):
    """Загружает версию с блокировкой чтения или редактирования.

    Args:
        db (Connection): Соединение в текущей транзакции.
        profile_id (UUID): Идентификатор профиля.
        number (int): Номер версии.
        edit (bool): Нужна ли исключительная блокировка для изменения.

    Returns:
        ProfileVersion: Найденная версия профиля.
    """
    return ProfileVersion(
        **required(
            db.execute(
                "SELECT * FROM profile_versions WHERE profile_id=%s AND number=%s "
                + ("FOR UPDATE" if edit else "FOR SHARE"),
                (profile_id, number),
            ).fetchone()
        )
    )


def get_published(db, profile_id, number):
    """Проверяет, что указанная версия доступна для новой проверки.

    Args:
        db (Connection): Открытое соединение с PostgreSQL.
        profile_id (UUID): Идентификатор профиля.
        number (int): Номер версии.

    Returns:
        ProfileVersion: Опубликованная версия профиля.
    """
    v = version(db, profile_id, number)
    v.expect("published")
    return v


def list_published(db):
    """Получает опубликованные варианты для формы запуска проверки.

    Args:
        db (Connection): Открытое соединение с PostgreSQL.

    Returns:
        list[dict]: Профили и их опубликованные версии, отсортированные по названию и
            номеру.
    """
    return db.execute(
        "SELECT name,scope,v.* FROM profiles JOIN profile_versions v ON id=profile_id WHERE state='published' ORDER BY name,number DESC"
    ).fetchall()


def catalog(db):
    """Собирает все профили со всеми версиями и правилами.

    Args:
        db (Connection): Открытое соединение с PostgreSQL.

    Returns:
        list[dict]: Полный каталог для административного интерфейса.
    """
    rows = db.execute("SELECT * FROM profiles ORDER BY name").fetchall()
    for row in rows:
        row["versions"] = db.execute(
            "SELECT * FROM profile_versions WHERE profile_id=%s ORDER BY number DESC",
            (row["id"],),
        ).fetchall()
        for v in row["versions"]:
            v["rules"] = ProfileVersion(**v).rules(db)
    return rows


def save_profile(db, info, id=None):
    """Создаёт профиль или обновите его сведения по идентификатору.

    Args:
        db (Connection): Соединение в транзакции редактирования.
        info (ProfileInfo): Название и область применения профиля.
        id (UUID | None): Идентификатор для обновления. Если не передан, создаётся профиль.

    Returns:
        dict: Запись профиля после сохранения.
    """
    if id:
        return required(
            db.execute(
                "UPDATE profiles SET name=%s,scope=%s WHERE id=%s RETURNING *",
                (info.name, info.scope, id),
            ).fetchone()
        )
    return db.execute(
        "INSERT INTO profiles(name,scope) VALUES(%s,%s) RETURNING *",
        (info.name, info.scope),
    ).fetchone()


def draft(db, id):
    """Создаёт черновую версию существующего профиля.

    Args:
        db (Connection): Соединение в транзакции создания.
        id (UUID): Идентификатор профиля.

    Returns:
        ProfileVersion: Созданный черновик.
    """
    return RequirementProfile(
        **required(db.execute("SELECT * FROM profiles WHERE id=%s", (id,)).fetchone())
    ).createDraft(db)


def seed(db):
    """Публикует исходный профиль СТУ при первом запуске.

    Args:
        db (Connection): Соединение в транзакции инициализации.

    Returns:
        None: Начальные правила записываются, только если каталог пуст.
    """
    if db.execute("SELECT 1 FROM profiles LIMIT 1").fetchone():
        return
    from .stu import RULES

    p = save_profile(
        db, ProfileInfo(name="СТУ 7.5–07–2021", scope="Учебные отчёты без рамки · СФУ")
    )
    v = draft(db, p["id"])
    v.setRules(db, RULES)
    v.publish(db)
