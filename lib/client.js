// dsh-plugin-tg-bridge client settings panel (DSH 0.4.x).
//
// Registers into the Plugins page's `plugins.bundle.config` slot (keyed by
// package name "dsh-plugin-tg-bridge") and reads/writes volatile Host config
// through DSH's authenticated `ctx.configForms` service (no custom HTTP route
// required; works identically in both Web and Desktop profiles).

window.__ModuleLoader__.load({
  id: "dsh-plugin-tg-bridge",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;

    const PKG_ID = "dsh-plugin-tg-bridge";
    const NS = "tg-bridge";

    function parseChatLines(text) {
      const out = [];
      String(text || "").split("\n").forEach((line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const m = trimmed.match(/^(-?\d+)(?:\s+(.*))?$/);
        if (!m) return;
        const item = { chatId: m[1] };
        if (m[2] !== undefined && m[2].trim() !== "") item.label = m[2].trim();
        out.push(item);
      });
      return out;
    }

    function formatChatLines(users) {
      return (Array.isArray(users) ? users : [])
        .map((u) => String(u.chatId) + (u.label ? " " + u.label : ""))
        .join("\n");
    }

    function parseIdLines(text) {
      return String(text || "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /^-?\d+$/.test(l));
    }

    function formatIdLines(ids) {
      return (Array.isArray(ids) ? ids : []).map(String).join("\n");
    }

    const zh = {
      title: "Telegram 遥控配置",
      summary: "配置 Bot Token、授权用户/群组、管理员、按钮归属与代理基址。",
      fieldBotToken: "Bot Token",
      placeholderToken: "输入 @BotFather 获取的 Bot Token",
      placeholderTokenSet: "••••••••（已设置，留空保持不变）",
      tokenSet: "（已设置）",
      fieldAllowedUsers: "允许的用户/群组（每行一个 chatId，可选备注）",
      placeholderUsers: "123456789\n-1001234567890 工作群",
      fieldAdminChatIds: "管理员 Chat ID（每行一个）",
      placeholderAdmins: "123456789",
      fieldAskerRequired: "提问/审批按钮仅发起者可点（askerRequired）",
      fieldTgApiBase: "Telegram API 基址",
      fieldPollTimeout: "轮询超时（秒）",
      loading: "加载配置中…",
      unavailable: "当前 profile 未启用 tg-bridge 插件配置。",
      readOnly: "当前配置只读，无法保存修改。",
      save: "保存",
      saving: "保存中…",
      saveFailed: "保存失败，请检查输入或稍后重试。",
      saveError: "保存异常: ",
      saveOk: "已保存，桥接已实时热更新",
      discard: "放弃",
      unsaved: "未保存",
      upToDate: "已同步",
      advancedHint: "也可通过环境变量 TG_BOT_TOKEN / TG_ALLOWED_CHAT 或 profile 的 cordis.patch.yml 配置；环境变量优先级最高。",
    };

    const en = {
      title: "Telegram remote settings",
      summary: "Configure bot token, authorized chats, admins, button ownership, and API base.",
      fieldBotToken: "Bot token",
      placeholderToken: "Enter bot token from @BotFather",
      placeholderTokenSet: "•••••••• (set — leave blank to keep)",
      tokenSet: " (set)",
      fieldAllowedUsers: "Allowed users/groups (one chat id per line, optional label)",
      placeholderUsers: "123456789\n-1001234567890 Team group",
      fieldAdminChatIds: "Admin chat IDs (one per line)",
      placeholderAdmins: "123456789",
      fieldAskerRequired: "Approval/question buttons clickable by the asker only",
      fieldTgApiBase: "Telegram API base URL",
      fieldPollTimeout: "Poll timeout (seconds)",
      loading: "Loading settings…",
      unavailable: "tg-bridge settings are unavailable in this profile.",
      readOnly: "Settings are read-only in this profile.",
      save: "Save",
      saving: "Saving…",
      saveFailed: "Save failed — check your input or retry.",
      saveError: "Save error: ",
      saveOk: "Saved — bridge updated live",
      discard: "Discard",
      unsaved: "Unsaved",
      upToDate: "Up to date",
      advancedHint: "You can also configure via TG_BOT_TOKEN / TG_ALLOWED_CHAT env vars (highest priority) or cordis.patch.yml.",
    };

    const ko = {
      title: "Telegram 리모트 설정",
      summary: "Bot Token, 허용 사용자/그룹, 관리자, 버튼 권한 및 API 주소를 설정합니다.",
      fieldBotToken: "Bot Token",
      placeholderToken: "@BotFather에서 발급받은 Bot Token 입력",
      placeholderTokenSet: "•••••••• (설정됨 — 비워 두면 유지)",
      tokenSet: " (설정됨)",
      fieldAllowedUsers: "허용할 사용자/그룹 (한 줄에 chatId 하나, 선택 라벨 가능)",
      placeholderUsers: "123456789\n-1001234567890 팀 그룹",
      fieldAdminChatIds: "관리자 Chat ID (한 줄에 하나)",
      placeholderAdmins: "123456789",
      fieldAskerRequired: "질문/승인 버튼을 요청자 본인만 클릭 가능 (askerRequired)",
      fieldTgApiBase: "Telegram API 기본 URL",
      fieldPollTimeout: "폴링 타임아웃 (초)",
      loading: "설정을 불러오는 중…",
      unavailable: "현재 프로필에서는 tg-bridge 설정을 사용할 수 없습니다.",
      readOnly: "현재 프로필에서는 설정이 읽기 전용입니다.",
      save: "저장",
      saving: "저장 중…",
      saveFailed: "저장에 실패했습니다. 입력 값을 확인한 뒤 다시 시도해 주세요.",
      saveError: "저장 오류: ",
      saveOk: "저장되었습니다 — 브리지에 즉시 반영됨",
      discard: "취소",
      unsaved: "저장되지 않음",
      upToDate: "동기화됨",
      advancedHint: "TG_BOT_TOKEN / TG_ALLOWED_CHAT 환경 변수(최우선) 또는 cordis.patch.yml로도 설정할 수 있습니다.",
    };

    const styles = {
      section: {
        border: "1px solid var(--dsw-alias-border-l2)",
        background: "var(--dsw-alias-bg-layer-2)",
        borderRadius: 12,
        padding: "16px 18px",
        display: "flex",
        flexDirection: "column",
        gap: 14,
      },
      header: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      },
      title: {
        margin: 0,
        fontSize: 15,
        fontWeight: 600,
        color: "var(--dsw-alias-label-primary)",
        lineHeight: 1.4,
      },
      badge: {
        whiteSpace: "nowrap",
        background: "var(--dsw-alias-bg-module-platform)",
        color: "var(--dsw-alias-label-secondary)",
        borderRadius: 999,
        padding: "2px 9px",
        fontSize: 11,
        fontWeight: 500,
        lineHeight: "17px",
      },
      fields: {
        display: "flex",
        flexDirection: "column",
        gap: 12,
      },
      row: {
        display: "flex",
        flexDirection: "column",
        gap: 5,
      },
      label: {
        fontSize: 12,
        fontWeight: 600,
        color: "var(--dsw-alias-label-secondary)",
      },
      input: {
        padding: "7px 10px",
        border: "1px solid var(--dsw-alias-border-l2)",
        borderRadius: 8,
        background: "var(--dsw-alias-bg-layer-1)",
        color: "var(--dsw-alias-label-primary)",
        font: "inherit",
        fontSize: 13,
        width: "100%",
        boxSizing: "border-box",
      },
      textarea: {
        padding: "7px 10px",
        border: "1px solid var(--dsw-alias-border-l2)",
        borderRadius: 8,
        background: "var(--dsw-alias-bg-layer-1)",
        color: "var(--dsw-alias-label-primary)",
        fontFamily: "monospace",
        fontSize: 12.5,
        minHeight: 62,
        resize: "vertical",
        whiteSpace: "pre",
        width: "100%",
        boxSizing: "border-box",
      },
      checkboxLabel: {
        display: "flex",
        alignItems: "center",
        gap: 8,
        cursor: "pointer",
        fontSize: 13,
        color: "var(--dsw-alias-label-primary)",
      },
      hint: {
        margin: 0,
        fontSize: 12,
        lineHeight: 1.5,
        color: "var(--dsw-alias-label-tertiary)",
      },
      error: {
        margin: 0,
        fontSize: 12,
        lineHeight: 1.5,
        color: "var(--dsw-alias-label-error)",
        flex: 1,
        minWidth: 0,
      },
      ok: {
        margin: 0,
        fontSize: 12,
        lineHeight: 1.5,
        color: "var(--dsw-alias-label-secondary)",
        flex: 1,
        minWidth: 0,
      },
      footer: {
        borderTop: "1px solid var(--dsw-alias-border-l2)",
        paddingTop: 12,
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 8,
        flexWrap: "wrap",
      },
      buttonBase: {
        appearance: "none",
        font: "inherit",
        cursor: "pointer",
        border: "1px solid transparent",
        borderRadius: 8,
        padding: "6px 14px",
        fontSize: 13,
        lineHeight: 1.4,
      },
    };

    function toDraft(val) {
      const v = val || {};
      return {
        botToken: "",
        allowedUsersText: formatChatLines(v.allowedUsers),
        adminChatIdsText: formatIdLines(v.adminChatIds),
        askerRequired: v.askerRequired !== false,
        tgApiBase: v.tgApiBase || "https://api.telegram.org",
        pollTimeoutSeconds: v.pollTimeoutSeconds === undefined ? 25 : v.pollTimeoutSeconds,
      };
    }

    function TgBridgeSettings(props) {
      const form = props.form;
      const describe = props.describe;
      const locale = props.locale;
      const t = props.t;

      // Subscribe to locale, form snapshot, and describe mirror (for redacted secret presence).
      React.useSyncExternalStore(
        (cb) => (locale && typeof locale.subscribe === "function" ? locale.subscribe(cb) : () => {}),
        () => (locale && typeof locale.getSnapshot === "function" ? locale.getSnapshot().active : "en"),
      );
      const snapshot = React.useSyncExternalStore(
        (cb) => form.subscribe(cb),
        () => form.getSnapshot(),
      );
      const mirror = React.useSyncExternalStore(
        (cb) => describe.subscribe(cb),
        () => describe.getSnapshot(),
      );

      if (props.view === "summary") {
        return t("summary");
      }

      const [draft, setDraft] = React.useState(null);
      const [draftRevision, setDraftRevision] = React.useState(undefined);
      const [saving, setSaving] = React.useState(false);
      const [errorMsg, setErrorMsg] = React.useState("");
      const [okMsg, setOkMsg] = React.useState("");

      const nsView = mirror && mirror.view && Array.isArray(mirror.view.namespaces)
        ? mirror.view.namespaces.find((item) => item.ns === NS)
        : undefined;
      const tokenSecret = nsView && Array.isArray(nsView.secrets)
        ? nsView.secrets.find((s) => Array.isArray(s.path) && s.path.length === 1 && s.path[0] === "botToken")
        : undefined;
      const hasSavedToken = !!(tokenSecret && tokenSecret.set);

      const current = draft || toDraft(snapshot.value);
      const dirty = draft !== null;
      const writable = snapshot.writable !== false;
      const disabled = saving || !writable;

      function updateDraft(patch) {
        if (draft === null) setDraftRevision(snapshot.revision);
        setDraft(Object.assign({}, current, patch));
        setErrorMsg("");
        setOkMsg("");
      }

      function handleDiscard() {
        setDraft(null);
        setDraftRevision(undefined);
        setErrorMsg("");
        setOkMsg("");
      }

      async function handleSave() {
        if (!dirty || saving || !writable) return;
        setSaving(true);
        setErrorMsg("");
        setOkMsg("");
        try {
          const ops = [];
          const trimmedToken = String(current.botToken || "").trim();
          if (trimmedToken !== "" && trimmedToken !== "••••••••") {
            ops.push({ op: "set", path: ["botToken"], value: trimmedToken });
          }
          ops.push({ op: "set", path: ["allowedUsers"], value: parseChatLines(current.allowedUsersText) });
          ops.push({ op: "set", path: ["adminChatIds"], value: parseIdLines(current.adminChatIdsText) });
          ops.push({ op: "set", path: ["askerRequired"], value: !!current.askerRequired });
          const apiBase = String(current.tgApiBase || "").trim() || "https://api.telegram.org";
          ops.push({ op: "set", path: ["tgApiBase"], value: apiBase });
          const pollNum = Number(current.pollTimeoutSeconds);
          if (Number.isFinite(pollNum) && pollNum > 0) {
            ops.push({ op: "set", path: ["pollTimeoutSeconds"], value: pollNum });
          }

          const ok = await form.mutate(ops, draftRevision);
          if (ok) {
            setDraft(null);
            setDraftRevision(undefined);
            setOkMsg(t("saveOk"));
          } else {
            setErrorMsg(t("saveFailed"));
          }
        } catch (e) {
          setErrorMsg(t("saveError") + String(e && e.message ? e.message : e));
        } finally {
          setSaving(false);
        }
      }

      if (snapshot.status === "loading") {
        return h("section", { style: styles.section },
          h("h3", { style: styles.title }, t("title")),
          h("p", { style: styles.hint, role: "status" }, t("loading")),
        );
      }

      if (snapshot.status === "unavailable") {
        return h("section", { style: styles.section },
          h("h3", { style: styles.title }, t("title")),
          h("p", { style: styles.hint, role: "status" }, t("unavailable")),
        );
      }

      const isTokenTyping = current.botToken !== "";
      const discardStyle = Object.assign({}, styles.buttonBase, {
        borderColor: "var(--dsw-alias-border-l2)",
        color: "var(--dsw-alias-label-secondary)",
        background: "transparent",
        opacity: (!dirty || saving) ? 0.45 : 1,
        cursor: (!dirty || saving) ? "default" : "pointer",
      });
      const saveStyle = Object.assign({}, styles.buttonBase, {
        background: "var(--dsw-alias-label-primary)",
        color: "var(--dsw-alias-bg-layer-3)",
        opacity: (!dirty || disabled) ? 0.45 : 1,
        cursor: (!dirty || disabled) ? "default" : "pointer",
      });

      return h("section", { style: styles.section },
        h("div", { style: styles.header },
          h("h3", { style: styles.title }, t("title")),
          h("span", { style: styles.badge }, dirty ? t("unsaved") : t("upToDate")),
        ),
        !writable ? h("p", { style: styles.hint, role: "status" }, t("readOnly")) : null,
        h("div", { style: styles.fields },
          h("div", { style: styles.row },
            h("label", { htmlFor: "tg-botToken", style: styles.label },
              t("fieldBotToken") + (hasSavedToken ? t("tokenSet") : ""),
            ),
            h("input", {
              id: "tg-botToken",
              type: isTokenTyping ? "text" : "password",
              style: styles.input,
              disabled,
              value: current.botToken,
              placeholder: hasSavedToken ? t("placeholderTokenSet") : t("placeholderToken"),
              onChange: (e) => updateDraft({ botToken: e.target.value }),
            }),
          ),
          h("div", { style: styles.row },
            h("label", { htmlFor: "tg-allowedUsers", style: styles.label }, t("fieldAllowedUsers")),
            h("textarea", {
              id: "tg-allowedUsers",
              style: styles.textarea,
              rows: 3,
              disabled,
              value: current.allowedUsersText,
              placeholder: t("placeholderUsers"),
              onChange: (e) => updateDraft({ allowedUsersText: e.target.value }),
            }),
          ),
          h("div", { style: styles.row },
            h("label", { htmlFor: "tg-adminChatIds", style: styles.label }, t("fieldAdminChatIds")),
            h("textarea", {
              id: "tg-adminChatIds",
              style: styles.textarea,
              rows: 2,
              disabled,
              value: current.adminChatIdsText,
              placeholder: t("placeholderAdmins"),
              onChange: (e) => updateDraft({ adminChatIdsText: e.target.value }),
            }),
          ),
          h("div", { style: styles.row },
            h("label", { htmlFor: "tg-askerRequired", style: styles.checkboxLabel },
              h("input", {
                id: "tg-askerRequired",
                type: "checkbox",
                disabled,
                checked: !!current.askerRequired,
                onChange: (e) => updateDraft({ askerRequired: e.target.checked }),
              }),
              t("fieldAskerRequired"),
            ),
          ),
          h("div", { style: styles.row },
            h("label", { htmlFor: "tg-tgApiBase", style: styles.label }, t("fieldTgApiBase")),
            h("input", {
              id: "tg-tgApiBase",
              type: "text",
              style: styles.input,
              disabled,
              value: current.tgApiBase,
              onChange: (e) => updateDraft({ tgApiBase: e.target.value }),
            }),
          ),
          h("div", { style: styles.row },
            h("label", { htmlFor: "tg-pollTimeoutSeconds", style: styles.label }, t("fieldPollTimeout")),
            h("input", {
              id: "tg-pollTimeoutSeconds",
              type: "number",
              min: 1,
              max: 60,
              style: styles.input,
              disabled,
              value: current.pollTimeoutSeconds === undefined ? "" : String(current.pollTimeoutSeconds),
              onChange: (e) => updateDraft({
                pollTimeoutSeconds: e.target.value === "" ? "" : Number(e.target.value),
              }),
            }),
          ),
        ),
        h("p", { style: styles.hint }, t("advancedHint")),
        h("div", { style: styles.footer },
          okMsg ? h("p", { style: styles.ok, role: "status" }, okMsg) : null,
          errorMsg ? h("p", { style: styles.error, role: "alert" }, errorMsg) : null,
          h("button", {
            type: "button",
            style: discardStyle,
            disabled: !dirty || saving,
            onClick: handleDiscard,
          }, t("discard")),
          h("button", {
            type: "button",
            style: saveStyle,
            disabled: !dirty || disabled,
            onClick: handleSave,
          }, saving ? t("saving") : t("save")),
        ),
      );
    }

    return {
      inject: ["slots", "locale", "configForms"],
      apply(ctx) {
        const slots = ctx.get("slots");
        const configForms = ctx.get("configForms");
        if (!slots || !configForms) return;

        const locale = ctx.get("locale");
        if (locale !== undefined) {
          ctx.effect(() => locale.register(NS, { zh, en, ko }), "tg-bridge: settings dictionaries");
        }
        const t = locale !== undefined
          ? locale.bind(NS)
          : (key) => (en[key] !== undefined ? en[key] : key);

        const form = configForms.get(NS);
        const describe = configForms.describe();

        slots.inject("plugins.bundle.config", () =>
          slots.register(
            {
              name: "plugins.bundle.config",
              key: PKG_ID,
              locale: NS,
            },
            (props) => h(TgBridgeSettings, Object.assign({}, props, { form, describe, locale, t })),
          ),
        );
      },
    };
  },
});
