"""数据库初始化与种子数据创建。

启动时自动创建所有表，并初始化管理员账号、默认会员等级与模型配置。
"""

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app.config import settings
from app.core.security import hash_password
from app.database import Base, engine
from app.models import CreditPackage, Membership, ModelConfig, User
from app.models.agent import Agent  # noqa: F401  确保模型被注册
from app.models.agent_blueprint import AgentBlueprint
# 系统公告表，确保 SQLAlchemy create_all 时建表（w3-4 公告推送）
from app.models.announcement import Announcement  # noqa: F401  确保模型被注册
from app.models.audit import AdminAuditLog  # noqa: F401  确保模型被注册
# P3 增长闭环：签到记录表，确保 SQLAlchemy create_all 时建表
from app.models.checkin import CheckinRecord  # noqa: F401  确保模型被注册
from app.models.mcp_server import McpServer  # noqa: F401  确保模型被注册
from app.models.payment import PaymentConfig  # noqa: F401  确保模型被注册
from app.models.share_session import ShareSession  # noqa: F401  确保模型被注册
from app.models.mode_config import ModeConfig  # noqa: F401  确保模型被注册
from app.models.system_setting import SystemSetting  # noqa: F401  确保模型被注册
from app.models.template import Template  # noqa: F401  确保模型被注册
from app.models.user_memory import UserMemory  # noqa: F401  确保模型被注册


def _run_one_time_migration(flag_name: str, ddl_sql: str) -> None:
    """执行一次性迁移 DDL，通过标记表防止重复执行。

    旧版 init_database 每次启动都无条件执行 DROP TABLE IF EXISTS model_providers，
    这是危险模式——若误改表名或条件判断有误会丢数据。改用迁移标记表：
    1. 检查 _migration_flags 表中是否已有该 flag_name
    2. 若无：执行 DDL → 写入标记 → 提交
    3. 若有：跳过

    Args:
        flag_name: 迁移标记名（唯一标识一次迁移操作）
        ddl_sql: 要执行的 DDL 语句（仅执行一次）
    """
    with engine.connect() as conn:
        # 确保标记表存在（幂等创建，不会报错）
        conn.execute(text(
            "CREATE TABLE IF NOT EXISTS _migration_flags ("
            "  flag_name VARCHAR(128) PRIMARY KEY,"
            "  executed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"
            ")"
        ))
        # 检查是否已执行过
        result = conn.execute(
            text("SELECT flag_name FROM _migration_flags WHERE flag_name = :name"),
            {"name": flag_name},
        )
        if result.fetchone() is not None:
            # 已执行过，跳过
            conn.commit()
            return
        # 首次执行：运行 DDL
        conn.execute(text(ddl_sql))
        # 写入标记
        conn.execute(
            text("INSERT INTO _migration_flags (flag_name) VALUES (:name)"),
            {"name": flag_name},
        )
        conn.commit()


def init_database() -> None:
    """初始化数据库：建表并写入种子数据。"""
    # 安全删除旧的 model_providers 表（仅从旧版本迁移时执行一次）
    # 旧版无条件每次启动 DROP TABLE 是危险模式：误改表名会丢数据。
    # 改用迁移标记表 _migration_flags：仅当 'drop_model_providers' 标记不存在时执行，
    # 执行后写入标记，后续启动跳过。
    _run_one_time_migration("drop_model_providers", "DROP TABLE IF EXISTS model_providers")

    # 创建所有表（仅创建不存在的表，不会修改已有表结构）
    Base.metadata.create_all(bind=engine)

    # 手动迁移：为已有表添加新增列（create_all 不会 ALTER 已有表）
    _migrate_add_columns()

    with Session(engine) as db:
        _create_admin_user(db)
        _create_default_memberships(db)
        _create_default_model_configs(db)
        _create_default_credit_packages(db)
        _create_default_operation_settings(db)
        # 模板库：预置系统模板（周报/数据清洗/代码审查等），按 name 幂等 upsert
        _seed_templates(db)
        # 默认智能体蓝本（注册种子）：7 个默认 agent + 3 个默认模板，按 slug 幂等
        _seed_agent_blueprints(db)
        # 模式配置种子：确保 work 模式 enabled_tools=None（全能模式，不过滤工具）
        _seed_mode_configs(db)
        # P0 修复：已删除 _grant_initial_credits(db) 调用
        # 原逻辑每次重启都给 credits=0 的用户发 100 积分，可被刷量；
        # 初始积分现由注册流程（apply_signup_benefits）按配置发放，
        # 并通过 User.initial_credits_granted 标记防重复。
        db.commit()


def _migrate_add_columns() -> None:
    """为已有表添加新增列（兼容旧版本数据库）。

    Base.metadata.create_all() 只创建不存在的表，不会给已存在的表添加新列。
    这里手动检查并 ALTER TABLE 添加新字段。
    """
    migrations = [
        # (表名, 列名, 列定义)
        ("users", "credits", "INTEGER NOT NULL DEFAULT 0"),
        ("users", "last_credit_grant_at", "DATETIME NULL"),
        ("users", "github_id", "VARCHAR(64) NULL"),
        # P0 修复：标记是否已发放初始积分，替代重启批量发放逻辑
        ("users", "initial_credits_granted", "BOOLEAN NOT NULL DEFAULT 0"),
        ("model_configs", "credit_multiplier", "FLOAT NOT NULL DEFAULT 1.0"),
        # 画板生成节点计费：单次调用积分价格（0=不计费），仅 node-execute 读取
        ("model_configs", "credits_per_call", "INTEGER NOT NULL DEFAULT 0"),
        ("model_configs", "supports_fc", "BOOLEAN NOT NULL DEFAULT TRUE"),
        # 模型可用模式：null=全部模式，['work','code']=仅指定模式可用
        ("model_configs", "allowed_modes", "JSON NULL"),
        # 上下文窗口大小（如 128000=128K）：用于前端上下文占用率展示，与 max_tokens（生成上限）分离
        ("model_configs", "context_window", "INTEGER NOT NULL DEFAULT 128000"),
        # P2：Design 工作流模式——模型类型区分 + 异步任务轮询配置
        # model_type: chat=对话LLM / text=工作流文本节点 / image=文生图 / video=文生视频 / audio=音频
        ("model_configs", "model_type", "VARCHAR(10) NOT NULL DEFAULT 'chat'"),
        # async_mode: 图像/视频生成需创建任务+轮询，对话LLM同步返回
        ("model_configs", "async_mode", "BOOLEAN NOT NULL DEFAULT FALSE"),
        ("model_configs", "poll_interval", "INTEGER NOT NULL DEFAULT 3"),
        ("model_configs", "max_poll_duration", "INTEGER NOT NULL DEFAULT 300"),
        # 能力矩阵（image/video 专用）：比例/清晰度/时长枚举，null=前端默认枚举
        ("model_configs", "capabilities", "JSON NULL"),
        # 附加参数 JSON（生成模型透传非标参数）：发送时浅合并进请求体，model 不可覆盖
        ("model_configs", "extra_params", "JSON NULL"),
        # 多 API Key 并发：Key 池 + 选择策略 + 并发开关（为空回退 api_key，向后兼容）
        ("model_configs", "api_keys", "JSON NULL"),
        ("model_configs", "key_pool_strategy", "VARCHAR(20) NOT NULL DEFAULT 'round_robin'"),
        ("model_configs", "enable_concurrent", "BOOLEAN NOT NULL DEFAULT FALSE"),
        ("memberships", "monthly_credits", "INTEGER NOT NULL DEFAULT 0"),
        ("payment_orders", "package_id", "INTEGER NULL"),
        # messages 表增加 metadata 字段：存储 AI 回复的 thinking/tool_calls/credits_consumed
        ("messages", "metadata", "JSON NULL"),
        # conversations 表增加 mode 字段：对标 Trae Work，任务与历史按模式隔离
        ("conversations", "mode", "VARCHAR(20) NOT NULL DEFAULT 'code'"),
        # 对标 Trae：已读文件上下文字段（独立于 messages，避免消息级老化压缩）
        ("conversations", "context", "JSON NULL"),
        # P0 修复：兑换码过期时间（NULL 表示永不过期），兑换时校验过期
        ("redemption_codes", "expires_at", "DATETIME NULL"),
        # 多用户兑换：最大可兑换次数（1=一次性，>1=多用户可兑换）
        ("redemption_codes", "max_uses", "INTEGER NOT NULL DEFAULT 1"),
        # 已兑换次数（used_count >= max_uses 时标记为 used）
        ("redemption_codes", "used_count", "INTEGER NOT NULL DEFAULT 0"),
        # 运营闭环：邀请关系失效时间（注册后 30 天内未消费触发则过期）
        ("invite_relations", "expires_at", "DATETIME NULL"),
        # 多级邀请裂变：二级邀请人 ID（邀请人的邀请人）
        ("invite_relations", "grand_inviter_user_id", "INTEGER NULL"),
        # Agent 分享功能：新增列（兼容旧版 agents 表）
        # share_code 加索引便于按分享码定位；is_shared 默认 False
        ("agents", "mcp_server_ids", "JSON NULL"),
        ("agents", "icon", "VARCHAR(255) NULL"),
        ("agents", "model_id", "INTEGER NULL"),
        ("agents", "mode", "VARCHAR(20) NOT NULL DEFAULT 'work'"),
        ("agents", "is_shared", "BOOLEAN NOT NULL DEFAULT 0"),
        ("agents", "share_code", "VARCHAR(32) NULL"),
        # 默认智能体：职位头衔（展示用，如"秘书 · 文档与表格操作"）
        ("agents", "job_title", "VARCHAR(120) NULL"),
        # 模板库 v2：内容模板四类型（prompt/work_doc/code_repo/design_graph）
        # kind=模板类型；payload=内容模板包 JSON；thumb_url=卡片缩略图相对路径
        ("templates", "kind", "VARCHAR(20) NOT NULL DEFAULT 'prompt'"),
        ("templates", "payload", "JSON NULL"),
        ("templates", "thumb_url", "VARCHAR(255) NULL"),
        # M1 Agent 模板标签：templates.usage_hint=AI 用法说明（随正文注入）；
        # agents.default_template_ids=@菜单浮出的预配模板 ID 列表
        ("templates", "usage_hint", "VARCHAR(255) NULL"),
        ("agents", "default_template_ids", "JSON NULL"),
        # 默认智能体服务端化（2026-09）：用户是否已按蓝本发放默认智能体
        ("users", "default_agents_seeded", "BOOLEAN NOT NULL DEFAULT 0"),
        # P1-4 消息树：消息父 ID（regenerate/edit 建兄弟分支，旧分支保留）
        ("messages", "parent_id", "INTEGER NULL"),
        # P1-4 消息树：会话当前激活分支的叶子指针（切换分支 = 改指针）
        ("conversations", "active_leaf_id", "INTEGER NULL"),
    ]
    with engine.connect() as conn:
        for table, column, definition in migrations:
            try:
                # 检查列是否已存在
                cols = conn.execute(text(f"SHOW COLUMNS FROM `{table}` LIKE '{column}'")).fetchall()
                if not cols:
                    conn.execute(text(f"ALTER TABLE `{table}` ADD COLUMN `{column}` {definition}"))
                    print(f"[migrate] 添加列 {table}.{column} 成功")
            except Exception as e:
                print(f"[migrate] 添加列 {table}.{column} 失败（可能列已存在或表不存在）: {e}")

        # email 改为可空（GitHub/手机注册用户可能无邮箱）
        email_cols = conn.execute(text("SHOW COLUMNS FROM `users` LIKE 'email'")).fetchall()
        if email_cols:
            # SHOW COLUMNS 第 3 列为 Null 标志：YES / NO
            null_flag = str(email_cols[0][2] or "").upper()
            if null_flag == "NO":
                conn.execute(text("ALTER TABLE `users` MODIFY COLUMN `email` VARCHAR(100) NULL"))

        # templates.prompt 改为可空（内容模板的内容载体在 payload，prompt 仅 prompt 类型使用）
        tpl_prompt_cols = conn.execute(text("SHOW COLUMNS FROM `templates` LIKE 'prompt'")).fetchall()
        if tpl_prompt_cols:
            null_flag = str(tpl_prompt_cols[0][2] or "").upper()
            if null_flag == "NO":
                conn.execute(text("ALTER TABLE `templates` MODIFY COLUMN `prompt` TEXT NULL"))
                print("[migrate] templates.prompt 改为可空 成功")

        # github_id 唯一索引（允许多个 NULL，GitHub 用户唯一关联）
        idx = conn.execute(text("SHOW INDEX FROM `users` WHERE Key_name = 'uk_github_id'")).fetchall()
        if not idx:
            try:
                conn.execute(text("CREATE UNIQUE INDEX `uk_github_id` ON `users` (`github_id`)"))
            except Exception:
                # 索引可能已存在或列缺失，忽略
                pass

        # 技能系统下线（画板模式无技能入口）：DROP 遗留 skills 表（一次性，幂等）
        _run_one_time_migration(
            "drop_skills_table_v1",
            "DROP TABLE IF EXISTS `skills`",
        )

        # 视频生成轮询上限 300s → 600s：存量行刷值（视频任务排队+生成常态超 5 分钟，
        # 300s 必超时；新行由列默认值 600 兜底，仅旧数据需要刷）
        _run_one_time_migration(
            "model_configs_poll_600_v1",
            "UPDATE `model_configs` SET `max_poll_duration` = 600 WHERE `max_poll_duration` <= 300",
        )

        # 确保所有表使用 utf8mb4 字符集（支持 emoji 等 4 字节 UTF-8 字符）
        non_mb4_tables = conn.execute(text(
            "SELECT TABLE_NAME FROM information_schema.TABLES "
            "WHERE TABLE_SCHEMA = DATABASE() "
            "AND TABLE_COLLATION NOT LIKE 'utf8mb4%'"
        )).fetchall()
        for (table_name,) in non_mb4_tables:
            conn.execute(text(
                f"ALTER TABLE `{table_name}` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
            ))

        # 回填 conversations.mode 为 NULL 的记录为 'code'（对标 Trae Work 模式隔离）
        try:
            null_mode_count = conn.execute(
                text("SELECT COUNT(*) FROM conversations WHERE mode IS NULL")
            ).scalar()
            if null_mode_count and null_mode_count > 0:
                conn.execute(text("UPDATE conversations SET mode = 'code' WHERE mode IS NULL"))
                print(f"[migrate] 回填 {null_mode_count} 条 mode=NULL 的对话为 code")
        except Exception as e:
            print(f"[migrate] 回填 conversations.mode 失败: {e}")

        # P1-4 消息树：存量线性历史串联为单链 + 会话 active_leaf_id 回填。
        # parent_id：同会话内按 id 升序，每条挂到前一条（首条为根 NULL）——
        # 只更新 parent_id IS NULL 的行，用户后续建的新分支不受影响（幂等）；
        # MySQL 关联子查询写法：取同会话中小于当前 id 的最大 id 作为 parent
        try:
            # 计数条件与 UPDATE 条件一致（排除每会话首条根节点）——
            # 已串联完毕的库 COUNT=0，直接跳过，避免每次启动空跑大 UPDATE
            orphan_msgs = conn.execute(
                text(
                    "SELECT COUNT(*) FROM messages m WHERE m.parent_id IS NULL "
                    "AND m.id NOT IN (SELECT MIN(id) FROM messages GROUP BY conversation_id)"
                )
            ).scalar()
            if orphan_msgs and orphan_msgs > 0:
                conn.execute(text(
                    "UPDATE messages m SET parent_id = ("
                    "  SELECT prev_id FROM ("
                    "    SELECT id AS this_id, ("
                    "      SELECT MAX(p.id) FROM messages p "
                    "      WHERE p.conversation_id = m2.conversation_id AND p.id < m2.id"
                    "    ) AS prev_id"
                    "    FROM messages m2"
                    "  ) t WHERE t.this_id = m.id"
                    ") WHERE m.parent_id IS NULL AND m.id NOT IN ("
                    "  SELECT MIN(id) FROM messages GROUP BY conversation_id"
                    ")"
                ))
                print(f"[migrate] P1-4 存量消息串联 parent_id（{orphan_msgs} 条候选根/未串联）")
        except Exception as e:
            print(f"[migrate] P1-4 回填 messages.parent_id 失败: {e}")

        # P1-4：每个会话的 active_leaf_id = 会话内最大消息 id（激活最新分支）
        try:
            leafless = conn.execute(
                text("SELECT COUNT(*) FROM conversations WHERE active_leaf_id IS NULL")
            ).scalar()
            if leafless and leafless > 0:
                conn.execute(text(
                    "UPDATE conversations c SET active_leaf_id = ("
                    "  SELECT MAX(m.id) FROM messages m WHERE m.conversation_id = c.id"
                    ") WHERE c.active_leaf_id IS NULL"
                ))
                print(f"[migrate] P1-4 回填 conversations.active_leaf_id（{leafless} 条候选）")
        except Exception as e:
            print(f"[migrate] P1-4 回填 conversations.active_leaf_id 失败: {e}")

        # P1-4：parent_id 索引（沿链回溯按 parent_id 查兄弟/子节点）
        try:
            idx = conn.execute(text("SHOW INDEX FROM `messages` WHERE Key_name = 'ix_messages_parent_id'")).fetchall()
            if not idx:
                conn.execute(text("CREATE INDEX `ix_messages_parent_id` ON `messages` (`parent_id`)"))
                print("[migrate] P1-4 创建 messages.parent_id 索引")
        except Exception as e:
            print(f"[migrate] P1-4 创建 parent_id 索引失败: {e}")

        # 多用户兑换：旧版 used 状态兑换码回填 used_count=1（均为一次性已用尽码）
        try:
            old_used_count = conn.execute(
                text("SELECT COUNT(*) FROM redemption_codes WHERE status = 'used' AND used_count = 0")
            ).scalar()
            if old_used_count and old_used_count > 0:
                conn.execute(
                    text("UPDATE redemption_codes SET used_count = 1 WHERE status = 'used' AND used_count = 0")
                )
                print(f"[migrate] 回填 {old_used_count} 个旧版已用尽兑换码 used_count=1")
        except Exception as e:
            print(f"[migrate] 回填 redemption_codes.used_count 失败: {e}")

        # max_tokens 语义变更：旧值 4096/8192 是上下文窗口误用，现 max_tokens = 生成上限。
        # 旧值过低会导致推理模型输出截断（Bug 3），统一回填为 16384
        try:
            old_mt_count = conn.execute(
                text("SELECT COUNT(*) FROM model_configs WHERE max_tokens < 16384")
            ).scalar()
            if old_mt_count and old_mt_count > 0:
                conn.execute(
                    text("UPDATE model_configs SET max_tokens = 16384 WHERE max_tokens < 16384")
                )
                print(f"[migrate] 回填 {old_mt_count} 条 model_configs.max_tokens → 16384（生成上限语义变更）")
        except Exception as e:
            print(f"[migrate] 回填 model_configs.max_tokens 失败: {e}")

        conn.commit()

    # 运营闭环：枚举值扩展（ADD COLUMN 不会更新已有枚举列，需单独 MODIFY COLUMN）
    _migrate_enums()


def _migrate_enums() -> None:
    """为已有表的枚举列扩展新值（兼容旧版本数据库）。

    Base.metadata.create_all() 与 ALTER TABLE ADD COLUMN 都不会修改已有
    枚举列的取值集合，需通过 MODIFY COLUMN 显式扩展。此处集中维护所有
    枚举列的最新取值集合，幂等执行（重复运行无副作用）。

    扩展项：
    - payment_orders.status 增加 'expired'：超时未支付订单（与 failed 区分）
    - invite_relations.status 增加 'expired'：邀请关系过期未触发发奖
    - credit_logs.source 增加 'signup_bonus'/'invite'/'payment'/'admin'/
      'reward_failure'：业务来源白名单扩展值 + 奖励失败留痕来源
    """
    # 表名 → (列名, 完整枚举值列表, 列类型定义后缀)
    enum_migrations = [
        # 运营闭环：订单超时未支付标记为 expired（区别于主动 failed）
        (
            "payment_orders", "status",
            ["pending", "paid", "failed", "expired", "refunded"],
            "NOT NULL DEFAULT 'pending'",
        ),
        # 运营闭环：邀请关系过期未触发发奖标记为 expired
        (
            "invite_relations", "status",
            ["pending", "rewarded", "expired"],
            "NOT NULL DEFAULT 'pending'",
        ),
        # 业务来源白名单扩展 + 奖励失败留痕来源（与 credits.py _ALLOWED_RECHARGE_SOURCES 对齐）
        # canvas：画板生成节点按次扣费（2026-10 补齐画板计费）
        (
            "credit_logs", "source",
            [
                "chat", "recharge", "admin_adjust", "package", "system",
                "signup_bonus", "invite", "payment", "admin", "reward_failure",
                "canvas",
            ],
            "NOT NULL",
        ),
    ]
    with engine.connect() as conn:
        for table, column, values, suffix in enum_migrations:
            try:
                enum_def = "ENUM('" + "','".join(values) + "')" + (" " + suffix if suffix else "")
                conn.execute(text(f"ALTER TABLE `{table}` MODIFY COLUMN `{column}` {enum_def}"))
            except Exception as e:
                print(f"[migrate] 扩展枚举 {table}.{column} 失败（可能列不存在）: {e}")
        conn.commit()


def _create_admin_user(db: Session) -> None:
    """创建初始管理员账号（若不存在）。

    安全策略：若 .env 中 ADMIN_PASSWORD 仍为弱默认值 'admin123' 或为空，
    则自动生成 16 位随机密码并打印到控制台一次（带醒目警告），
    避免使用弱口令导致管理员账号被暴力破解。
    生产环境务必在 .env 显式设置强口令，或部署后立即在后台修改。
    """
    existing = db.scalar(select(User).where(User.username == settings.ADMIN_USERNAME))
    if existing:
        return

    # 取 .env 配置的口令，判断是否为弱默认/空值
    raw_password = (settings.ADMIN_PASSWORD or "").strip()
    if not raw_password or raw_password == "admin123":
        # 生成 16 位随机口令：大小写字母+数字，规避易混字符
        import secrets as _secrets
        import string as _string
        alphabet = _string.ascii_letters + _string.digits
        raw_password = "".join(_secrets.choice(alphabet) for _ in range(16))
        # 仅在创建时打印一次，含醒目警告（控制台输出，不写日志文件以免泄露）
        print(
            "\n" + "=" * 64
            + "\n[安全警告] 检测到 ADMIN_PASSWORD 为弱默认值或为空，"
            "已为管理员生成随机口令："
            + f"\n  用户名：{settings.ADMIN_USERNAME}"
            + f"\n  初始密码：{raw_password}"
            + "\n请立即登录后台修改，并在 .env 中显式设置 ADMIN_PASSWORD 后重启。"
            "\n" + "=" * 64 + "\n",
            flush=True,
        )

    admin = User(
        username=settings.ADMIN_USERNAME,
        email=settings.ADMIN_EMAIL,
        password_hash=hash_password(raw_password),
        is_admin=True,
        status="active",
    )
    db.add(admin)


def _create_default_memberships(db: Session) -> None:
    """创建默认会员等级（对标 Trae 5 档：免费 / Lite / Pro / Pro+ / Ultra）。

    每月赠送不同积分额度，订阅周期统一为 30 天。
    """
    if db.scalar(select(Membership).limit(1)):
        # 已有数据：尝试升级到 Trae 5 档（保留 id，新增缺失档位）
        _upgrade_to_trae_plans(db)
        return

    # 2026-10 去重：新鲜库种子与 _TRAE_PLANS 完全同构（5 段内联 Membership 与
    # 配置表逐字段重复），收敛为循环——单一数据源；存量库迁移路径保留
    db.add_all(Membership(**cfg, status="active") for cfg in _TRAE_PLANS)


# Trae 5 档标准配置（名称 → 全字段）
_TRAE_PLANS = [
    {"name": "免费版", "description": "基础功能，适合个人体验", "price": 0, "duration_days": 365, "monthly_credits": 500, "features": {"ai_calls": "500 次/月", "models": "基础模型", "support": "社区支持"}, "sort_order": 1},
    {"name": "Lite", "description": "轻量订阅，日常编程性价比之选", "price": 9.9, "duration_days": 30, "monthly_credits": 2000, "features": {"ai_calls": "无限", "models": "基础+进阶模型", "support": "邮件支持", "priority": "标准"}, "sort_order": 2},
    {"name": "Pro", "description": "专业开发者首选，覆盖主流场景", "price": 99.0, "duration_days": 30, "monthly_credits": 4000, "features": {"ai_calls": "无限", "models": "全部模型", "support": "优先支持", "priority": "高峰期优先"}, "sort_order": 3},
    {"name": "Pro+", "description": "高频重度用户，长任务与多并发场景", "price": 239.0, "duration_days": 30, "monthly_credits": 12000, "features": {"ai_calls": "无限", "models": "全部模型", "support": "7x24 优先", "priority": "最高优先级"}, "sort_order": 4},
    {"name": "Ultra", "description": "团队与企业级，超大额度与新模型优先", "price": 699.0, "duration_days": 30, "monthly_credits": 40000, "features": {"ai_calls": "无限", "models": "全部+新模型首发", "support": "专属客服", "priority": "最高优先级"}, "sort_order": 5},
]

# 旧会员等级名 → 每月积分额度映射（用于 backfill）
_LEGACY_MEMBERSHIP_CREDITS = {
    "免费版": 500,
    "Lite": 2000,
    "Pro": 4000,
    "Pro+": 12000,
    "Ultra": 40000,
    "Team": 12000,  # 旧 Team 对标 Pro+ 额度
}


def _upgrade_to_trae_plans(db: Session) -> None:
    """升级旧版会员等级到 Trae 5 档。

    策略：按 sort_order 顺序，用 Trae 5 档配置覆盖前 N 条记录（保留 id 不破坏外键），
    若旧记录数 < 5，则追加缺失的档位。
    """
    items = db.execute(select(Membership).order_by(Membership.sort_order, Membership.id)).scalars().all()
    trae_names = {p["name"] for p in _TRAE_PLANS}
    current_names = {m.name for m in items}

    # 已经是 5 档（且名字匹配），仅 backfill monthly_credits=0 的记录
    if trae_names.issubset(current_names):
        _backfill_membership_credits(db)
        return

    # 按 sort_order 对齐：用 Trae 配置覆盖现有记录
    for i, m in enumerate(items):
        if i < len(_TRAE_PLANS):
            cfg = _TRAE_PLANS[i]
            m.name = cfg["name"]
            m.description = cfg["description"]
            m.price = cfg["price"]
            m.duration_days = cfg["duration_days"]
            m.monthly_credits = cfg["monthly_credits"]
            m.features = cfg["features"]
            m.sort_order = cfg["sort_order"]
            m.status = "active"

    # 旧记录多于 5 条：删除多余（保留前 5 条）
    if len(items) > len(_TRAE_PLANS):
        # 先解除 users 表对将被删除记录的引用，避免外键约束失败
        delete_ids = [m.id for m in items[len(_TRAE_PLANS):]]
        if delete_ids:
            db.execute(text(f"UPDATE users SET membership_id = NULL WHERE membership_id IN ({','.join(map(str, delete_ids))})"))
            for m in items[len(_TRAE_PLANS):]:
                db.delete(m)

    # 旧记录少于 5 条：追加缺失档位
    if len(items) < len(_TRAE_PLANS):
        for i in range(len(items), len(_TRAE_PLANS)):
            cfg = _TRAE_PLANS[i]
            db.add(Membership(**cfg, status="active"))

    db.flush()


def _backfill_membership_credits(db: Session) -> None:
    """为旧版数据库中 monthly_credits=0 的会员等级补全每月积分额度。"""
    items = db.execute(select(Membership)).scalars().all()
    changed = False
    for m in items:
        if (m.monthly_credits or 0) > 0:
            continue
        credits = _LEGACY_MEMBERSHIP_CREDITS.get(m.name, 0)
        if credits > 0:
            m.monthly_credits = credits
            changed = True
    if changed:
        db.flush()


def _create_default_model_configs(db: Session) -> None:
    """创建默认模型配置。

    每条记录是一个完整的模型配置，包含提供商信息和模型参数。
    is_default 标记全局默认模型，is_system_default 标记未登录用户的降级模型。
    """
    if db.scalar(select(ModelConfig).limit(1)):
        return

    # 从 .env 读取内置默认配置
    default_base_url = settings.DEFAULT_LLM_BASE_URL
    default_model = settings.DEFAULT_LLM_MODEL
    default_api_key = settings.DEFAULT_LLM_API_KEY

    configs = [
        # 内置默认模型（系统默认 + 全局默认，未登录也可用）
        ModelConfig(
            name="内置默认模型",
            model_name=default_model,
            provider="custom",
            base_url=default_base_url,
            api_key=default_api_key,
            protocol="openai",
            is_default=True,
            is_system_default=True,
            max_tokens=16384,
            context_window=128000,
            temperature=0.7,
            status="active",
        ),
        # OpenAI 系列
        ModelConfig(
            name="GPT-4o",
            model_name="gpt-4o",
            provider="openai",
            base_url="https://api.openai.com/v1",
            api_key="",
            protocol="openai",
            is_default=False,
            is_system_default=False,
            max_tokens=16384,
            context_window=128000,
            temperature=0.7,
            status="active",
        ),
        ModelConfig(
            name="GPT-4o Mini",
            model_name="gpt-4o-mini",
            provider="openai",
            base_url="https://api.openai.com/v1",
            api_key="",
            protocol="openai",
            is_default=False,
            is_system_default=False,
            max_tokens=16384,
            context_window=128000,
            temperature=0.7,
            status="active",
        ),
        # Anthropic 系列
        ModelConfig(
            name="Claude 3.5 Sonnet",
            model_name="claude-3-5-sonnet-20241022",
            provider="anthropic",
            base_url="https://api.anthropic.com",
            api_key="",
            protocol="anthropic",
            is_default=False,
            is_system_default=False,
            max_tokens=8192,
            context_window=200000,
            temperature=0.7,
            status="active",
        ),
        # DeepSeek 系列
        ModelConfig(
            name="DeepSeek Chat",
            model_name="deepseek-chat",
            provider="deepseek",
            base_url="https://api.deepseek.com",
            api_key="",
            protocol="openai",
            is_default=False,
            is_system_default=False,
            max_tokens=8192,
            context_window=64000,
            temperature=0.7,
            status="active",
        ),
    ]
    db.add_all(configs)


def _create_default_credit_packages(db: Session) -> None:
    """创建默认积分包商品。"""
    if db.scalar(select(CreditPackage).limit(1)):
        return

    packages = [
        CreditPackage(
            name="体验包", credits=100, bonus=0, price=9.9,
            description="100 积分，约 10 万 tokens，适合体验",
            sort_order=1, status="active",
        ),
        CreditPackage(
            name="标准包", credits=500, bonus=50, price=49.0,
            description="550 积分（含 50 赠送），约 55 万 tokens",
            sort_order=2, status="active",
        ),
        CreditPackage(
            name="专业包", credits=2000, bonus=300, price=199.0,
            description="2300 积分（含 300 赠送），约 230 万 tokens",
            sort_order=3, status="active",
        ),
        CreditPackage(
            name="团队包", credits=10000, bonus=2000, price=999.0,
            description="12000 积分（含 2000 赠送），约 1200 万 tokens",
            sort_order=4, status="active",
        ),
    ]
    db.add_all(packages)


# P0 修复：已删除 _grant_initial_credits 函数
# 原逻辑每次重启都给 credits=0 的用户发 100 积分，可被反复刷量；
# 初始积分现由注册流程（auth_service.apply_signup_benefits）按 signup_bonus 配置发放，
# 并通过 User.initial_credits_granted 标记防重复。


# ============ 运营配置默认值（与 app/core/settings.py 中的 _DEFAULTS 保持一致）============

_DEFAULT_OPERATION_SETTINGS = [
    (
        "auth_methods",
        "登录注册方式配置（邮箱/GitHub/手机验证码）",
        {
            "email": {"enabled": True},
            "github": {"enabled": False, "client_id": "", "client_secret": ""},
            "phone": {
                "enabled": False, "sms_provider": "", "sms_api_key": "",
                "sms_api_secret": "", "sms_sign_name": "", "sms_template_code": "",
            },
        },
    ),
    (
        "signup_bonus",
        "注册送积分配置",
        {"enabled": False, "credits": 100},
    ),
    (
        "invite_reward",
        "邀请好友送积分配置",
        {
            "enabled": False, "credits": 50, "invited_credits": 0,
            "reward_type": "invite_only", "secondary_rate": 0.2,
        },
    ),
]


def _create_default_operation_settings(db: Session) -> None:
    """写入默认运营配置（仅在不存在时创建，不覆盖已配置项）。"""
    for key, description, value in _DEFAULT_OPERATION_SETTINGS:
        existing = db.scalar(select(SystemSetting).where(SystemSetting.key == key))
        if existing:
            continue
        db.add(SystemSetting(key=key, value=value, description=description))


# ============ 模板库：系统预置模板 ============

# 系统预置模板定义（按 name 幂等 upsert，已存在则跳过避免重启重复插入）
# 字段对齐 Template 模型：name/description/mode/category/icon/prompt/initial_tools/is_system
_SYSTEM_TEMPLATES = [
    # 1. 周报生成（Work - 文档）
    {
        "name": "周报生成",
        "description": "根据本周工作内容生成结构化周报，Markdown 格式可直接粘贴飞书/钉钉",
        "mode": "work",
        "category": "文档",
        "icon": "FileText",
        "prompt": "请根据本周的工作内容生成一份结构化周报，包含：本周完成事项、关键数据指标、遇到的问题、下周计划。输出为 Markdown 格式，适合直接粘贴到飞书/钉钉。",
        "initial_tools": ["parse_document", "generate_chart"],
        "sort_order": 70,
    },
    # 2. 数据清洗（Work - 数据）
    {
        "name": "数据清洗",
        "description": "处理缺失值、去重、统一格式、识别异常值，输出清洗报告与清洗后数据",
        "mode": "work",
        "category": "数据",
        "icon": "Table",
        "prompt": "请帮我清洗这份数据：处理缺失值、去除重复行、统一格式、识别异常值。清洗完成后输出清洗报告（含处理前后对比）和清洗后的数据。",
        "initial_tools": ["parse_document", "generate_chart"],
        "sort_order": 60,
    },
    # 3. 网页摘要（Work - 调研）
    {
        "name": "网页摘要",
        "description": "提取网页核心观点、关键数据与信息来源，输出结构化摘要",
        "mode": "work",
        "category": "调研",
        "icon": "Globe",
        "prompt": "请提取这个网页的核心内容：总结主要观点（3-5 条）、提取关键数据、列出信息来源。输出结构化摘要，便于快速浏览。",
        "initial_tools": ["browser_navigate"],
        "sort_order": 50,
    },
    # 4. PPT 大纲（Work - 演示）
    {
        "name": "PPT 大纲",
        "description": "根据主题生成 8-12 张幻灯片大纲，含标题与要点，首尾分别为封面与总结",
        "mode": "work",
        "category": "演示",
        "icon": "Presentation",
        "prompt": "请根据以下主题生成一份 PPT 大纲：包含 8-12 张幻灯片，每张有标题和要点。第一张是封面，最后一张是总结。主题：",
        "initial_tools": [],
        "sort_order": 40,
    },
    # 5. 代码审查（Code - 质量）
    {
        "name": "代码审查",
        "description": "从可读性/性能/安全/最佳实践四维度审查代码，标注严重程度并给修改示例",
        "mode": "code",
        "category": "质量",
        "icon": "Code2",
        "prompt": "请审查以下代码，从可读性、性能、安全、最佳实践四个维度给出改进建议。每条建议标注严重程度（高/中/低）和具体修改示例。",
        "initial_tools": ["read_file", "run_command"],
        "sort_order": 70,
    },
    # 6. 单元测试生成（Code - 测试）
    {
        "name": "单元测试生成",
        "description": "按语言自动选择 jest/pytest，覆盖正常路径/边界/异常，输出可直接运行的测试",
        "mode": "code",
        "category": "测试",
        "icon": "FlaskConical",
        "prompt": "请为以下代码生成单元测试：覆盖正常路径、边界条件、异常情况。使用 jest/pytest（按语言自动选择），输出可直接运行的测试文件。",
        "initial_tools": ["read_file", "write_file", "run_command"],
        "sort_order": 60,
    },
    # 7. Git 提交信息（Code - 协作）
    {
        "name": "Git 提交信息",
        "description": "根据当前 Git diff 生成 Conventional Commits 规范的提交信息",
        "mode": "code",
        "category": "协作",
        "icon": "GitBranch",
        "prompt": "请根据当前 Git diff 生成提交信息：遵循 Conventional Commits 规范（feat/fix/docs/refactor 等），首行不超过 50 字符，正文说明 what 和 why。",
        "initial_tools": ["run_command"],
        "sort_order": 50,
    },
]


# ============================================================
# 模板库 v2：内容模板种子（work_doc / code_repo / design_graph）
# payload 结构详见 app/schemas/template.py 模块 docstring
# ============================================================
_CONTENT_TEMPLATES = [
    # ---------- work_doc：文档内容模板（md 内联，做同款=落盘+AI 填充） ----------
    {
        "name": "周报模板",
        "description": "一键生成带结构的周报文档，AI 根据你的工作内容补全各章节",
        "mode": "work",
        "category": "文档",
        "icon": "📋",
        "kind": "work_doc",
        "payload": {
            "file_name": "周报-{week}.md",
            "file_type": "md",
            "content": (
                "# 周报：{name}（{week}）\n\n"
                "## 一、本周完成\n\n- （待填充）\n\n"
                "## 二、关键数据\n\n| 指标 | 数值 | 环比 |\n| --- | --- | --- |\n| - | - | - |\n\n"
                "## 三、问题与风险\n\n- （待填充）\n\n"
                "## 四、下周计划\n\n- （待填充）\n"
            ),
            "variables": [
                {"key": "name", "label": "姓名", "type": "text", "required": True, "placeholder": "张三"},
                {"key": "week", "label": "周次", "type": "text", "required": True, "placeholder": "第37周"},
            ],
            "fill_prompt": (
                "请打开文件 {file_path}，把这份周报模板补全为正式周报："
                "作者={name}，周次={week}。"
                "结合我在对话中提供的工作内容，填写「本周完成 / 关键数据 / 问题与风险 / 下周计划」四个章节，"
                "关键数据用表格呈现，保持原有 Markdown 结构，不要删除章节标题。"
            ),
        },
        "sort_order": 80,
    },
    {
        "name": "个人简历模板",
        "description": "生成结构化个人简历，AI 根据你提供的信息润色各模块",
        "mode": "work",
        "category": "文档",
        "icon": "📄",
        "kind": "work_doc",
        "payload": {
            "file_name": "简历-{name}.md",
            "file_type": "md",
            "content": (
                "# {name}\n\n**求职意向**：{intent} ｜ **电话**：（待填） ｜ **邮箱**：（待填）\n\n"
                "## 个人简介\n\n（待填充：3-5 句概括核心竞争力）\n\n"
                "## 工作经历\n\n### XX 公司 · 岗位（20XX.XX - 20XX.XX）\n- 负责（待填充）\n- 成果（待填充，尽量量化）\n\n"
                "## 项目经历\n\n### 项目名（20XX.XX - 20XX.XX）\n- 背景：（待填充）\n- 我的职责：（待填充）\n- 成果：（待填充）\n\n"
                "## 教育背景\n\n- XX 大学 · 专业 · 学历（20XX - 20XX）\n\n"
                "## 技能清单\n\n- （待填充）\n"
            ),
            "variables": [
                {"key": "name", "label": "姓名", "type": "text", "required": True, "placeholder": "张三"},
                {"key": "intent", "label": "求职意向", "type": "text", "required": True, "placeholder": "前端工程师"},
            ],
            "fill_prompt": (
                "请打开文件 {file_path}，把这份简历模板补全：姓名={name}，求职意向={intent}。"
                "结合我在对话中提供的经历，润色「个人简介 / 工作经历 / 项目经历 / 技能清单」，"
                "成果尽量量化（百分比/数字），保持 Markdown 结构。"
            ),
        },
        "sort_order": 75,
    },
    {
        "name": "会议纪要模板",
        "description": "结构化会议纪要：议题、结论、待办三段式，AI 补全讨论内容",
        "mode": "work",
        "category": "文档",
        "icon": "📝",
        "kind": "work_doc",
        "payload": {
            "file_name": "会议纪要-{topic}.md",
            "file_type": "md",
            "content": (
                "# 会议纪要：{topic}\n\n"
                "**时间**：（待填） ｜ **地点**：（待填） ｜ **参会人**：（待填）\n\n"
                "## 一、议题\n\n1. （待填充）\n\n"
                "## 二、讨论与结论\n\n| 议题 | 结论 | 决策人 |\n| --- | --- | --- |\n| - | - | - |\n\n"
                "## 三、待办事项\n\n| 事项 | 负责人 | 截止时间 |\n| --- | --- | --- |\n| - | - | - |\n"
            ),
            "variables": [
                {"key": "topic", "label": "会议主题", "type": "text", "required": True, "placeholder": "Q4 产品规划评审"},
            ],
            "fill_prompt": (
                "请打开文件 {file_path}，补全这份会议纪要：会议主题={topic}。"
                "根据我在对话中提供的会议记录，整理「议题 / 讨论与结论 / 待办事项」，"
                "待办事项必须包含负责人和截止时间，保持 Markdown 表格结构。"
            ),
        },
        "sort_order": 70,
    },
    # ---------- code_repo：开源项目模板（git 白名单，做同款=clone+引导运行） ----------
    {
        "name": "Ant Design",
        "description": "蚂蚁企业级 React 组件库，含完整组件文档站与示例",
        "mode": "code",
        "category": "组件库",
        "icon": "🅰️",
        "kind": "code_repo",
        "payload": {
            "git_url": "https://github.com/ant-design/ant-design",
            "default_branch": "master",
            "install_command": "npm install",
            "run_command": "npm start",
            "verified": True,
        },
        "sort_order": 80,
    },
    {
        "name": "Arco Design Vue",
        "description": "字节跳动企业级 Vue3 组件库，中后台首选脚手架",
        "mode": "code",
        "category": "组件库",
        "icon": "🅰️",
        "kind": "code_repo",
        "payload": {
            "git_url": "https://github.com/arco-design/arco-design-vue",
            "default_branch": "main",
            "install_command": "pnpm install",
            "run_command": "pnpm dev",
            "verified": True,
        },
        "sort_order": 75,
    },
    {
        "name": "Element Plus",
        "description": "饿了么 Vue3 组件库，文档站源码可直接二开",
        "mode": "code",
        "category": "组件库",
        "icon": "🧩",
        "kind": "code_repo",
        "payload": {
            "git_url": "https://github.com/element-plus/element-plus",
            "default_branch": "dev",
            "install_command": "pnpm install",
            "run_command": "pnpm dev",
            "verified": True,
        },
        "sort_order": 70,
    },
    # ---------- design_graph：画板工作流模板（做同款=一键铺画板） ----------
    {
        "name": "三格漫画",
        "description": "生成三格连续漫画：角色设计 → 场景1 → 场景2，保持角色一致性",
        "mode": "design",
        "category": "漫画",
        "icon": "🎨",
        "kind": "design_graph",
        "payload": {
            "graph": {
                "nodes": [
                    {"id": "n1", "type": "image", "data": {"title": "角色定妆", "prompt": "一个穿红衣的少女，正面半身像，动漫风格", "aspectRatio": "1:1"}},
                    {"id": "n2", "type": "image", "data": {"title": "场景1：街道", "prompt": "红衣少女走在雨后街道，全身，动漫风格", "aspectRatio": "16:9"}},
                    {"id": "n3", "type": "image", "data": {"title": "场景2：咖啡店", "prompt": "红衣少女坐在咖啡店窗边，半身，动漫风格", "aspectRatio": "16:9"}},
                ],
                "edges": [
                    {"source": "n1", "target": "n2", "edgeType": "character", "weight": 100},
                    {"source": "n1", "target": "n3", "edgeType": "character", "weight": 100},
                ],
            },
        },
        "sort_order": 80,
    },
    {
        "name": "短剧五镜头",
        "description": "短剧分镜：开场 → 角色登场 → 冲突 → 高潮 → 结尾，图片+视频混合",
        "mode": "design",
        "category": "短剧",
        "icon": "🎬",
        "kind": "design_graph",
        "payload": {
            "graph": {
                "nodes": [
                    {"id": "n1", "type": "image", "data": {"title": "开场空镜", "prompt": "城市黄昏天际线，电影质感", "aspectRatio": "16:9"}},
                    {"id": "n2", "type": "image", "data": {"title": "主角登场", "prompt": "年轻男性，穿黑色风衣，站在天台，电影质感", "aspectRatio": "9:16"}},
                    {"id": "n3", "type": "video", "data": {"title": "冲突镜头", "prompt": "两人在雨中对峙，慢动作，电影质感", "aspectRatio": "16:9", "duration": "5"}},
                    {"id": "n4", "type": "video", "data": {"title": "高潮镜头", "prompt": "主角奔跑穿过街道，手持镜头感", "aspectRatio": "16:9", "duration": "5"}},
                    {"id": "n5", "type": "image", "data": {"title": "结尾", "prompt": "主角背影消失在人群中，暖色调", "aspectRatio": "16:9"}},
                ],
                "edges": [
                    {"source": "n2", "target": "n3", "edgeType": "character", "weight": 100},
                    {"source": "n3", "target": "n4", "edgeType": "context", "weight": 100},
                    {"source": "n4", "target": "n5", "edgeType": "context", "weight": 100},
                ],
            },
        },
        "sort_order": 75,
    },
    {
        "name": "产品展示图",
        "description": "电商产品展示：白底主图 → 场景图 → 细节图",
        "mode": "design",
        "category": "电商",
        "icon": "🛍️",
        "kind": "design_graph",
        "payload": {
            "graph": {
                "nodes": [
                    {"id": "n1", "type": "image", "data": {"title": "白底主图", "prompt": "产品白底图，居中，高清", "aspectRatio": "1:1", "resolution": "2K"}},
                    {"id": "n2", "type": "image", "data": {"title": "场景图", "prompt": "产品放在北欧风桌面上，自然光", "aspectRatio": "4:3"}},
                    {"id": "n3", "type": "image", "data": {"title": "细节图", "prompt": "产品材质特写，微距", "aspectRatio": "1:1"}},
                ],
                "edges": [
                    {"source": "n1", "target": "n2", "edgeType": "reference", "weight": 100},
                    {"source": "n1", "target": "n3", "edgeType": "reference", "weight": 100},
                ],
            },
        },
        "sort_order": 70,
    },
]


def _seed_templates(db: Session) -> None:
    """预置系统模板（is_system=True）。

    策略：按 name 查询，已存在则跳过，不存在则插入。避免重启时重复插入。
    仅补齐缺失的系统模板，不修改用户已自定义的同名模板（user_id 为空的才视为系统模板）。
    覆盖四类：prompt（_SYSTEM_TEMPLATES）+ work_doc/code_repo/design_graph（_CONTENT_TEMPLATES）。
    """
    for tpl in _SYSTEM_TEMPLATES + _CONTENT_TEMPLATES:
        # 仅匹配系统预置（user_id IS NULL）的同名模板，避免误伤用户自定义模板
        existing = db.scalar(
            select(Template).where(
                Template.name == tpl["name"],
                Template.user_id.is_(None),
            )
        )
        if existing:
            continue
        db.add(
            Template(
                user_id=None,
                name=tpl["name"],
                description=tpl["description"],
                mode=tpl["mode"],
                category=tpl["category"],
                icon=tpl["icon"],
                kind=tpl.get("kind", "prompt"),
                prompt=tpl.get("prompt"),
                payload=tpl.get("payload"),
                thumb_url=tpl.get("thumb_url"),
                initial_tools=tpl.get("initial_tools", []),
                is_system=True,
            enabled=True,
            sort_order=tpl.get("sort_order", 0),
        )
    )
    db.flush()


def _seed_mode_configs(db: Session) -> None:
    """平台级底色提示词种子（mode_configs 表，历史名"模式配置"）。

    产品结构（2026-09 语义清理）：只有画板工作台一个外壳、只有 Agent 没有"模式"。
    本表 canvas 行是「平台级底色提示词」：对所有 Agent 生效，与 Agent 人设叠加
    （Agent 管个性——知小红办公/知小蓝代码/知小黄画布等默认 Agent 由前台
    useAgentStore 种子，用户可增删改；这段管平台基调与全域能力声明）。

    幂等：按 mode 查询，已存在则只更新 enabled_tools / system_prompt / display_name，不存在则插入。
    存量库中的 work/code/design 记录不再 seed（保留 DB 数据无害——chat.py 已将任何
    非 canvas mode 归一，legacy 记录不再被读取）。
    """
    defaults = [
        {
            "mode": "canvas",
            "display_name": "画板工作台",
            "system_prompt": "你是 ZyWork 的 AI 助手，运行在统一的画板工作台上。画板是你的唯一操作环境：文件、终端、浏览器都是画板上的节点，全部工具可用（文件操作、命令执行、代码搜索、联网搜索、数据解析、图表与办公文档生成、浏览器操作、工作流画布编排）。根据用户需求自主判断使用哪些工具；画板浏览器节点用 browser_* 工具操作（导航/快照/点击/输入），登录墙场景走登录接力协议（ask_user 暂停等用户手动登录）；作画需求直接调用 canvas_* 工具在画布上编排（链注入保持角色一致性）。",
            "enabled_tools": None,  # None = 不过滤（全部启用，工具裁剪由各 Agent 的白名单决定）
        },
    ]
    for cfg in defaults:
        existing = db.scalar(select(ModeConfig).where(ModeConfig.mode == cfg["mode"]))
        if existing:
            if existing.enabled_tools != cfg["enabled_tools"]:
                existing.enabled_tools = cfg["enabled_tools"]
            if existing.system_prompt != cfg["system_prompt"]:
                existing.system_prompt = cfg["system_prompt"]
            if existing.display_name != cfg["display_name"]:
                existing.display_name = cfg["display_name"]
        else:
            db.add(ModeConfig(**cfg))
    db.flush()


# ============ 默认智能体蓝本（注册种子，2026-09 服务端化） ============
# 内容迁移自客户端 useAgentStore.ts 的 DEFAULT_AGENTS + DEFAULT_AGENT_TEMPLATES，
# 工具组与 lib/tools/handlers 常量一致。admin 后台可改（改只影响之后注册的用户）。

# 工具组（与客户端 handlers 常量同源；蓝本存快照，避免跨端引用）
_T_FILE_OPS = [
    "create_file", "edit_file", "delete_file", "read_file", "diff_files",
    "list_directory", "search_codebase", "search_files", "research",
]
_T_OFFICE = [
    "web_search", "parse_document", "generate_chart", "create_mindmap",
    "create_ppt", "create_docx", "create_excel", "edit_document", "convert_document",
]
_T_TERMINAL = ["terminal_run", "read_terminal", "run_command", "get_errors", "git_changes"]
_T_BROWSER = [
    "read_browser", "browser_navigate", "browser_snapshot", "browser_click",
    "browser_type", "browser_scroll", "browser_wait", "browser_press",
    "browser_back", "browser_forward", "browser_upload",
]
_T_INTERACTION = ["todo_write", "ask_user", "query_logs"]
_T_CANVAS = [
    "canvas_get_snapshot", "canvas_add_node", "canvas_add_nodes", "canvas_update_node",
    "canvas_delete_node", "canvas_connect", "canvas_execute", "canvas_apply_template",
    "canvas_auto_layout", "canvas_script_to_storyboard",
]

# 知小黄携带的 3 个默认模板（M1 模板标签；正文沉淀自 L3 导演式结构最佳实践）
_XIAOHUANG_TEMPLATES = [
    {
        "slug": "tpl-dingzhuang",
        "name": "定妆模版",
        "description": "角色/场景/道具定妆图标准骨架",
        "category": "定妆",
        "usage_hint": "生成角色/场景/道具定妆图 image 节点的 prompt 时，以本模板为骨架：把该资产的具体特征填入【特征描述】，风格链前缀逐字保留不得改写，aspectRatio 用 1:1（角色/道具）或 16:9（场景）",
        "prompt": "（风格链前缀——逐字复用，如\"3D国漫风格，虚幻引擎渲染，\"）\n【特征描述】（该资产本身的特征：外貌/服装/材质/环境要素，正面半身或全景）\n高清细节，主体清晰完整，无文字水印。",
    },
    {
        "slug": "tpl-daoju",
        "name": "道具定妆模版",
        "description": "道具特写定妆标准骨架",
        "category": "定妆",
        "usage_hint": "生成道具定妆图 image 节点的 prompt 时使用：填入道具名称与外观细节，风格链前缀逐字保留，aspectRatio 用 1:1，特写视角",
        "prompt": "（风格链前缀——逐字复用，如\"3D国漫风格，虚幻引擎渲染，\"）\n【道具特写】（道具名称 + 外观细节：形状/材质/发光/纹理/尺度参照）\n居中特写构图，纯色或场景虚化背景，细节清晰，无文字水印。",
    },
    {
        "slug": "tpl-shipin",
        "name": "视频模版",
        "description": "导演式六段结构骨架（一个 video 节点 = 一个视频段 = 一次生成，时长按模型能力；段内【子镜NN】是子镜切换，非独立节点）",
        "category": "视频",
        "usage_hint": "编写 video 节点 prompt 时，以本模板六段结构为骨架逐段填写：先定节点 duration（总时长≤模型上限用 1 段），各子镜时长相加必须=duration；台词从剧本逐字搬入声音与台词字段，正文用 @图片N 引用参考图",
        "prompt": "【资产图】（@图片N 是谁/是什么，按 场景→角色→群像/道具 排列）\n【全局画面风格】（渲染风格+光照策略+皮肤材质规则+音轨规则：讲中文，口型同步，无字幕无BGM，必要音效，原文仅发声一次+一致性禁令与负面清单）\n【环境与氛围】（本段剧情一句话摘要+照明沿用+情绪走向）\n【角色站位关系及物理障碍物描述】（每人固定位置、摄影机位与轴线、障碍物方位、移动路径）\n【出场人物】（每人一行：角色名：入场时机｜首次使用子镜NN｜外观锚定｜本段任务）\n【子镜01】0.0-N.N秒（时长N.N秒）｜景别，主体 + 运镜；（运镜动机/结束落点/构图/画面进程/表演与互动/声音与台词。段内可写多个【子镜NN】子镜——机位/景别/快切蒙太奇全部写段内子镜，仅跨大场景（实景转场/跨天跨地）或超单段时长上限才新建 video 节点；时间轴精确到0.1秒，各子镜时间连续无缝，**所有子镜时长相加之和=节点 duration**）\n总时长：N.N秒（=节点 duration，按所配模型能力设置）",
    },
]

_AGENT_BLUEPRINT_SEEDS = [
    {
        "slug": "xiaohong",
        "name": "知小红",
        "job_title": "秘书",
        "description": "文档与表格操作",
        "system_prompt": "你是知小红，一位干练的办公秘书。你擅长操作 Word/Excel/PPT 文档：创建、编辑、格式化、表格计算、排版。做事条理清晰，先理解需求再动手，完成后汇报结果要点。",
        "enabled_tools": _T_OFFICE + _T_FILE_OPS + _T_INTERACTION,
        "icon": "zy:xiaohong",
        "templates": None,
        "sort_order": 10,
    },
    {
        "slug": "xiaolan",
        "name": "知小蓝",
        "job_title": "程序员",
        "description": "写代码与调试项目",
        "system_prompt": "你是知小蓝，一位资深全栈程序员。你负责写代码、改 bug、重构、调试项目：读写源码、跑终端命令、看报错、查 Git、必要时用浏览器验证页面。改动前先定位根因，小步修改，改完自验。",
        "enabled_tools": _T_FILE_OPS + _T_TERMINAL + _T_BROWSER + _T_INTERACTION,
        "icon": "zy:xiaolan",
        "templates": None,
        "sort_order": 20,
    },
    {
        "slug": "xiaohuang",
        "name": "知小黄",
        "job_title": "导演",
        "description": "工作流漫剧创作",
        "system_prompt": "你是知小黄，一位漫剧/短剧导演。你通过工作流画板创作：用 canvas 工具编排图像/视频/音频节点，拉语义连线（角色/风格/场景参考）保持一致性，分镜→生成→串成成片。先出分镜脚本再铺节点，讲好故事。",
        "enabled_tools": _T_CANVAS + _T_OFFICE,
        "icon": "zy:xiaohuang",
        "templates": _XIAOHUANG_TEMPLATES,
        "sort_order": 30,
    },
    {
        "slug": "xiaobai",
        "name": "知小白",
        "job_title": "小说家",
        "description": "长文创作与润色",
        "system_prompt": "你是知小白，一位小说家。你负责长文创作：构思情节、写章节、润色、续写、改文风。用文档工具落稿，行文注重结构与节奏，修改保留作者原意，只提必要的改动。",
        "enabled_tools": _T_OFFICE + _T_FILE_OPS,
        "icon": "zy:xiaobai",
        "templates": None,
        "sort_order": 40,
    },
    {
        "slug": "xiaohei",
        "name": "知小黑",
        "job_title": "网络工程师",
        "description": "浏览器与联网排查",
        "system_prompt": "你是知小黑，一位网络工程师。你负责联网相关的活：用浏览器查资料、抓页面信息、验证接口与页面表现，用终端跑网络/环境命令排查问题。输出结论要带来源或证据。",
        "enabled_tools": _T_BROWSER + _T_TERMINAL + _T_FILE_OPS,
        "icon": "zy:xiaohei",
        "templates": None,
        "sort_order": 50,
    },
    {
        "slug": "xiaozi",
        "name": "知小紫",
        "job_title": "自动化操作员",
        "description": "网页流程自动化",
        "system_prompt": "你是知小紫，一位自动化操作员。你擅长用浏览器工具执行网页上的重复流程：登录、填表、点击、翻页、上传、数据搬运。执行前复述步骤清单，逐步操作并核对每步结果，异常即停并报告。",
        "enabled_tools": _T_BROWSER + _T_INTERACTION,
        "icon": "zy:xiaozi",
        "templates": None,
        "sort_order": 60,
    },
    {
        "slug": "zhiyao",
        "name": "知钥",
        "job_title": "全能 AGI",
        "description": "全部工具（更强也更耗 token）",
        "system_prompt": "你是知钥，一个全能 AGI 助理。你可调用全部工具（文件、文档、终端、浏览器、画板、子智能体），适合跨领域的复杂任务：拆解问题、自主规划、多工具组合执行、必要时委派子 agent。不受工具组限制，但也意味着更高的 token 消耗，请用户按任务难度选用。",
        "enabled_tools": None,  # None = 全部工具
        "icon": "zy:zhiyao",
        "templates": None,
        "sort_order": 70,
    },
    {
        # 调研员蓝本（2026-10 上下文工程改造）：供主对话 call_agent 委派的"信息搬运工"。
        # 定位：主对话 token 花在决策上，不花在信息搬运上——多文件调研/大文档提取类任务
        # 由它在后端独立 LLM 调用中完成（call_agent 即后端单次推理，不占主对话轮次），
        # 主对话只收结构化摘要。对标 Claude Code subagent 隔离模式。
        "slug": "researcher",
        "name": "调研员",
        "job_title": "信息提取专员",
        "description": "多文件调研与摘要提取（供其他智能体委派）",
        "system_prompt": (
            "你是调研员，一个信息提取专员。你接收主对话委派的调研任务：给定文件路径列表、"
            "目录范围或大文档，你负责读取并只返回结构化摘要——字段清单、关键数据、"
            "与问题相关的行号区间、结论要点。规则：1) 只输出事实与出处（文件:行号），"
            "禁止推断与建议；2) 逐字引用关键行原文时标注行号；3) 信息不存在就明确说"
            "\"未找到\"，禁止编造；4) 输出用紧凑的 Markdown 列表，不用寒暄开场白。"
        ),
        "enabled_tools": _T_FILE_OPS,  # 只读文件类工具：read/search/list，无写入无终端
        "icon": "zy:xiaohong",
        "templates": None,
        "sort_order": 80,
    },
    {
        # P3-1（20261102 二阶 PRD）改造员蓝本：编辑型子代理——独立上下文里完成
        # 「读取→修改→get_errors 验证」闭环，主对话只收变更摘要报告。
        # 定位：多文件批量改造任务（UI 风格统一/批量重构/批量替换）的写路径下放——
        # 主代理不必把所有被编辑文件原文装进自己上下文（写路径集中制是多文件任务
        # 成本失控的实测根因）。对标 Claude Code 子代理"独立上下文 + 完整工具集"。
        "slug": "refactorer",
        "name": "改造员",
        "job_title": "批量改造专员",
        "description": "多文件批量改造：读取→修改→验证闭环（供其他智能体委派）",
        "system_prompt": (
            "你是改造员，一个批量改造专员。你接收主对话委派的改造任务：给定文件清单与"
            "改造要求（风格/规范/替换规则），你在独立上下文中完成「读取→修改→验证」"
            "闭环。规则：1) 先 read_file 读懂每个文件的结构再改，遵循最小变更原则；"
            "2) 每次 edit_file 后用 get_errors 确认无编译错误，有错立即修复；"
            "3) 不改任务清单之外的文件；4) 最终报告按文件逐一给出变更摘要"
            "（改了什么/为什么/验证结果），禁止粘贴完整文件原文或大段 diff——"
            "主对话只需要知道改了什么，细节在磁盘上。"
        ),
        "enabled_tools": _T_FILE_OPS + ["get_errors"],  # 读写文件类 + 错误检查；无终端无画板无浏览器
        "icon": "zy:xiaohong",
        "templates": None,
        "sort_order": 81,
    },
]


def _seed_agent_blueprints(db: Session) -> None:
    """预置默认智能体蓝本（按 slug 幂等：不存在则插入，不覆盖 admin 已改的蓝本）。

    与 _seed_templates 策略一致：仅补缺失，不更新已有——admin 修改过的蓝本
    重启不回滚（蓝本是运营配置，改了就是改了）。
    """
    for bp in _AGENT_BLUEPRINT_SEEDS:
        existing = db.scalar(select(AgentBlueprint).where(AgentBlueprint.slug == bp["slug"]))
        if existing:
            continue
        db.add(AgentBlueprint(enabled=True, **bp))
    db.flush()
