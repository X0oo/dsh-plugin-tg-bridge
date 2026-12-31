// DSH <-> Telegram bridge core (DSH 0.4.x native in-process Host integration).
//
// Architecture:
//   - A Telegram getUpdates poll loop ONLY enqueues updates (never blocks on
//     processing); a separate worker drains the queue. Button callbacks and
//     new messages stay responsive even while a turn is running.
//   - Host Cordis listeners drive progress directly in-process:
//       * session/event -> assistant text forwarded immediately, tool calls
//         coalesced into one editable progress message deleted at turn/end.
//       * approval/request waterfall -> inline-keyboard buttons for TG turns.
//       * user-questions/request waterfall -> inline-keyboard buttons (or
//         free-text reply) for TG turns, supporting multi-question batches.
//   - Host services (sessionController, sessions, agents, modelController,
//     agentPresets, permissionPresets, settings) handle all commands directly
//     in-process, working identically in both `dsh web` and `dsh desktop`.
//   - State (per-user sessions, getUpdates offset, chat languages, restart
//     marker) persists to a JSON file so restarts are lossless.

import { readFileSync, writeFileSync, readlinkSync } from "node:fs";
import { loadavg } from "node:os";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { dshHomePath } from "./home-local.js";
import { createTelegramClient } from "./telegram.js";
import { formatForTelegram, unescapeMarkdownV2 } from "./markdown.js";

/** Conventional web log location under the harness home (watchdog fallback). */
const dshHomeLogPath = dshHomePath("dsh-web.log");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MESSAGE_LIMIT = 4000;
/** Settings namespace matching the cordis.patch.yml entry id. */
const SETTINGS_NS = "tg-bridge";

/**
 * UI strings, chat-language aware (zh / en / ko).
 * Language is chosen per chat from Telegram's from.language_code.
 */
const I18N = {
  working: {
    zh: "🤖 收到，agent 开始干活…",
    en: "🤖 Got it, the agent is working…",
    ko: "🤖 받았습니다. 에이전트가 작업을 시작합니다…",
  },
  turnTimeout: {
    zh: "⏰ 10 分钟超时，agent 可能还在跑，稍后查网页端。",
    en: "⏰ 10-minute timeout; the agent may still be running. Check the DSH UI later.",
    ko: "⏰ 10분 시간 초과되었습니다. 에이전트가 계속 실행 중일 수 있으니 DSH UI에서 확인해 주세요.",
  },
  startOk: {
    zh: "DSH 桥接在线 ✅ 直接发消息即可。",
    en: "DSH bridge online ✅ Send a message to start.",
    ko: "DSH 브리지가 온라인입니다 ✅ 바로 메시지를 보내세요.",
  },
  unauthorized: {
    zh: "⛔ 未授权，暂时无法使用。\n你的 Chat ID：{id}\n{hint}",
    en: "⛔ Not authorized yet.\nYour Chat ID: {id}\n{hint}",
    ko: "⛔ 아직 권한이 없습니다.\n내 Chat ID: {id}\n{hint}",
  },
  unauthorizedHintAdmin: {
    zh: "把 Chat ID 发给管理员（{admin}）即可开通。",
    en: "Send this Chat ID to the admin ({admin}) to get access.",
    ko: "이 Chat ID를 관리자({admin})에게 전달해 권한을 요청하세요.",
  },
  unauthorizedHintNone: {
    zh: "当前部署未配置管理员，需要在插件配置页或配置文件里授权。",
    en: "No admin is configured; authorize this chat on the Plugins page or in cordis.patch.yml.",
    ko: "관리자가 설정되어 있지 않습니다. 플러그인 설정 페이지 또는 cordis.patch.yml에서 권한을 추가하세요.",
  },
  handleError: {
    zh: "❌ 出错了：{err}",
    en: "❌ Error: {err}",
    ko: "❌ 오류가 발생했습니다: {err}",
  },
  restartDone: {
    zh: "🔄 重启完成\n\n{body}",
    en: "🔄 Restart complete\n\n{body}",
    ko: "🔄 재시작이 완료되었습니다\n\n{body}",
  },

  noSessions: {
    zh: "暂无会话。直接发消息会自动创建，或用 /use new 新建。",
    en: "No sessions yet. Send a message to create one, or /use new.",
    ko: "세션이 없습니다. 메시지를 보내면 자동 생성되거나 /use new로 새로 만들 수 있습니다.",
  },
  sessionsHeader: {
    zh: "📋 会话列表（共 {n} 个）:{owner}",
    en: "📋 Sessions ({n}):{owner}",
    ko: "📋 세션 목록 (총 {n}개):{owner}",
  },
  sessionsOwner: {
    zh: "\n（管理员视图：DSH 全部会话，含 UI 端创建的）",
    en: "\n(admin view: all DSH sessions, incl. UI-created)",
    ko: "\n(관리자 보기: UI에서 생성된 세션을 포함한 전체 DSH 세션)",
  },
  sessionsHint: {
    zh: "用 /use <编号|ID|标题> 切换，/rename <新标题> 重命名，/use new 新建会话（可先选模式）。",
    en: "/use <num|ID|title> to switch, /rename <title> to rename, /use new to create (pick a mode first).",
    ko: "/use <번호|ID|제목>으로 전환, /rename <제목>으로 이름 변경, /use new로 새 세션을 만듭니다.",
  },
  srcTg: { zh: "[TG {label}]", en: "[TG {label}]", ko: "[TG {label}]" },
  srcWeb: { zh: "[DSH]", en: "[DSH]", ko: "[DSH]" },
  useCreated: {
    zh: "🆕 已新建并切换到会话 {sid}",
    en: "🆕 Created and switched to session {sid}",
    ko: "🆕 새 세션을 만들고 전환했습니다: {sid}",
  },
  useNewPickMode: {
    zh: "🆕 新建会话 — 先选模式（创建后即固定，发第一条消息前仍可换）：",
    en: "🆕 New session — pick a mode first (fixed once the first message starts):",
    ko: "🆕 새 세션 — 먼저 모드를 선택하세요 (첫 메시지가 시작되면 고정됩니다):",
  },
  useNewCreated: {
    zh: "✅ 已用 {mode} 模式新建并切换到会话 {sid}",
    en: "✅ Created and switched to session {sid} in {mode} mode",
    ko: "✅ {mode} 모드로 새 세션을 만들고 전환했습니다: {sid}",
  },
  useAmbiguous: {
    zh: "🤔 “{target}” 匹配到 {n} 个会话，用编号选一个：\n\n{list}",
    en: "🤔 “{target}” matches {n} sessions; pick one by number:\n\n{list}",
    ko: "🤔 “{target}”과(와) 일치하는 세션이 {n}개 있습니다. 번호로 선택하세요:\n\n{list}",
  },
  useNotFound: {
    zh: "❌ 找不到会话 “{target}”。支持：编号（/sessions 里的序号）、完整/开头部分 ID、标题关键字。",
    en: "❌ No session “{target}”. Try: a number (from /sessions), a full/partial ID, or a title keyword.",
    ko: "❌ “{target}” 세션을 찾을 수 없습니다. /sessions 번호, 전체/앞부분 ID, 또는 제목 키워드를 입력하세요.",
  },
  useSwitched: {
    zh: "🔀 已切换到会话 {label}",
    en: "🔀 Switched to session {label}",
    ko: "🔀 세션으로 전환했습니다: {label}",
  },

  permUnavailable: {
    zh: "❌ 权限服务不可用（当前 profile 未挂载 permissionPresets）。",
    en: "❌ Permission service unavailable (permissionPresets is not mounted in this profile).",
    ko: "❌ 권한 서비스를 사용할 수 없습니다 (현재 프로필에 permissionPresets가 없습니다).",
  },
  permDefault: {
    zh: "当前默认预设: {p}\n可用: {names}\n用法: /permission default <name>",
    en: "Current default: {p}\nAvailable: {names}\nUsage: /permission default <name>",
    ko: "현재 기본 프리셋: {p}\n사용 가능: {names}\n사용법: /permission default <name>",
  },
  permUnknown: {
    zh: "❌ 未知预设 {name}（可用: {names}）",
    en: "❌ Unknown preset {name} (available: {names})",
    ko: "❌ 알 수 없는 프리셋입니다: {name} (사용 가능: {names})",
  },
  permDefaultSet: {
    zh: "✅ 默认预设已设为 {name}（影响新会话）",
    en: "✅ Default preset set to {name} (applies to new sessions)",
    ko: "✅ 기본 프리셋을 {name}(으)로 설정했습니다 (새 세션에 적용).",
  },
  permNoSession: {
    zh: "❌ 找不到当前会话 {sid} 的 Session 对象，无法切换权限。",
    en: "❌ No live Session for {sid}; cannot switch permission.",
    ko: "❌ 현재 세션 {sid}을(를) 찾을 수 없어 권한을 변경할 수 없습니다.",
  },
  permSwitched: {
    zh: "✅ 已切换到预设 {name}",
    en: "✅ Switched to preset {name}",
    ko: "✅ 권한 프리셋을 {name}(으)로 변경했습니다.",
  },
  permTitle: {
    zh: "🔐 当前预设: {p}\n会话: {label}\n\n点按钮切换权限：",
    en: "🔐 Current preset: {p}\nSession: {label}\n\nTap a button to switch:",
    ko: "🔐 현재 프리셋: {p}\n세션: {label}\n\n버튼을 눌러 권한을 변경하세요:",
  },

  modelUsage: {
    zh: "用法: /model <编号>（编号见 /models）",
    en: "Usage: /model <num> (numbers from /models)",
    ko: "사용법: /model <번호> (/models에서 번호 확인)",
  },
  modelNoNum: {
    zh: "❌ 没有编号 {target}。用 /models 查看。",
    en: "❌ No number {target}. See /models.",
    ko: "❌ {target}번 모델이 없습니다. /models로 목록을 확인하세요.",
  },
  modelSwitched: {
    zh: "✅ 已切换到模型 {name}（{provider}）{eff}",
    en: "✅ Switched to model {name} ({provider}){eff}",
    ko: "✅ 모델을 {name} ({provider})(으)로 전환했습니다{eff}",
  },
  modelSwitchedEff: {
    zh: "，推理强度 {eff}",
    en: ", reasoning effort {eff}",
    ko: ", 추론 강도 {eff}",
  },
  modelFailed: {
    zh: "❌ 切换失败: {err}",
    en: "❌ Switch failed: {err}",
    ko: "❌ 모델 전환 실패: {err}",
  },
  modelEffortPrompt: {
    zh: "🎛 请选择 {name} 的思考强度：",
    en: "🎛 Pick the reasoning effort for {name}:",
    ko: "🎛 {name}의 추론 강도를 선택하세요:",
  },
  modelsTitle: {
    zh: "📚 模型列表（发 /model <编号> 切换当前会话）:",
    en: "📚 Models (send /model <num> to switch the current session):",
    ko: "📚 모델 목록 (/model <번호>로 현재 세션 모델 전환):",
  },
  modelsCurrent: {
    zh: "当前: {cur}",
    en: "Current: {cur}",
    ko: "현재: {cur}",
  },
  modelsEffort: {
    zh: "\n推理强度: {eff}（/effort 修改）",
    en: "\nReasoning effort: {eff} (use /effort)",
    ko: "\n추론 강도: {eff} (/effort로 변경)",
  },
  modelsCurrentMark: {
    zh: "（当前）",
    en: " (current)",
    ko: " (현재)",
  },

  renameUsage: {
    zh: "用法: /rename <新标题>（重命名当前会话）",
    en: "Usage: /rename <title> (renames the current session)",
    ko: "사용법: /rename <새 제목> (현재 세션 이름 변경)",
  },
  renameOk: {
    zh: "✅ 已重命名为: {title}",
    en: "✅ Renamed to: {title}",
    ko: "✅ 세션 이름을 변경했습니다: {title}",
  },
  renameFailed: {
    zh: "❌ 重命名失败: {err}",
    en: "❌ Rename failed: {err}",
    ko: "❌ 이름 변경 실패: {err}",
  },

  effortNoModel: {
    zh: "❌ 无法读取当前模型信息。",
    en: "❌ Could not read the current model info.",
    ko: "❌ 현재 모델 정보를 읽을 수 없습니다.",
  },
  effortUnset: { zh: "未设置", en: "unset", ko: "미설정" },
  unknown: { zh: "未知", en: "unknown", ko: "알 수 없음" },
  effortNoSupport: {
    zh: "🧠 当前模型: {model}\n推理强度: {eff}\n\n该模型不支持推理强度调节。",
    en: "🧠 Model: {model}\nEffort: {eff}\n\nThis model does not support reasoning effort.",
    ko: "🧠 현재 모델: {model}\n추론 강도: {eff}\n\n이 모델은 추론 강도 조절을 지원하지 않습니다.",
  },
  effortTitle: {
    zh: "🧠 当前模型: {model}\n当前推理强度: {eff}\n\n点按钮修改：",
    en: "🧠 Model: {model}\nCurrent effort: {eff}\n\nTap a button to adjust:",
    ko: "🧠 현재 모델: {model}\n현재 추론 강도: {eff}\n\n버튼을 눌러 변경하세요:",
  },
  effortReply: {
    zh: "✅ 推理强度已设为 {name}",
    en: "✅ Reasoning effort set to {name}",
    ko: "✅ 추론 강도를 {name}(으)로 설정했습니다.",
  },

  restartDenied: {
    zh: "⛔ 仅管理员可执行 /restart。",
    en: "⛔ Admin only: /restart.",
    ko: "⛔ 관리자만 /restart를 실행할 수 있습니다.",
  },
  restartDesktopUnsupported: {
    zh: "ℹ️ 当前运行在 Desktop 应用中，请直接在 DeepSeek Harness 桌面端重启。",
    en: "ℹ️ Running inside the Desktop profile; restart from the DeepSeek Harness Desktop app.",
    ko: "ℹ️ Desktop 프로필에서 실행 중입니다. DeepSeek Harness 데스크톱 앱에서 재시작해 주세요.",
  },
  restartPending: {
    zh: "⚠️ 重启已在进行中，请稍候（若长时间未恢复再试）。",
    en: "⚠️ A restart is already in progress; please wait.",
    ko: "⚠️ 이미 재시작이 진행 중입니다. 잠시 기다려 주세요.",
  },
  restarting: {
    zh: "🔄 正在重启 DSH web…（约 10 秒后自动汇报状态）",
    en: "🔄 Restarting DSH web… (status report follows in ~10s)",
    ko: "🔄 DSH web을 재시작하는 중입니다… (약 10초 후 상태를 자동으로 알려드립니다)",
  },
  restartFailed: {
    zh: "❌ 重启失败: {err}",
    en: "❌ Restart failed: {err}",
    ko: "❌ 재시작 실패: {err}",
  },

  persistUnready: {
    zh: "❌ 设置服务尚未就绪，请稍后重试。",
    en: "❌ Settings service not ready; retry shortly.",
    ko: "❌ 설정 서비스가 아직 준비되지 않았습니다. 잠시 후 다시 시도해 주세요.",
  },
  persistFailed: {
    zh: "❌ 保存授权失败（配置只读？）: {err}",
    en: "❌ Failed to save access config (read-only?): {err}",
    ko: "❌ 권한 설정 저장 실패: {err}",
  },

  adminOnly: {
    zh: "⛔ 仅管理员可执行 {cmd}。",
    en: "⛔ Admin only: {cmd}.",
    ko: "⛔ 관리자만 {cmd}을(를) 실행할 수 있습니다.",
  },
  usersHeader: {
    zh: "📋 授权列表（{n}）:\n\n{list}\n\n/grant <chatId> 添加\n/revoke <chatId> 移除\n/admin [off] <chatId> 设置/取消管理员",
    en: "📋 Authorized ({n}):\n\n{list}\n\n/grant <chatId> add\n/revoke <chatId> remove\n/admin [off] <chatId> manage admins",
    ko: "📋 허용 목록 ({n}):\n\n{list}\n\n/grant <chatId> 추가\n/revoke <chatId> 제거\n/admin [off] <chatId> 관리자 지정/해제",
  },
  usersEmpty: { zh: "（空）", en: "(empty)", ko: "(비어 있음)" },
  grantUsage: {
    zh: "用法: /grant <chatId>（群里直接 /grant 授权当前群）",
    en: "Usage: /grant <chatId> (in-group /grant grants the group)",
    ko: "사용법: /grant <chatId> (그룹에서는 /grant만 입력하면 현재 그룹을 허용)",
  },
  grantBadId: {
    zh: "❌ 无法解析 chatId: {target}",
    en: "❌ Cannot parse chatId: {target}",
    ko: "❌ chatId를 해석할 수 없습니다: {target}",
  },
  grantAlready: {
    zh: "ℹ️ {id} 已在授权列表。",
    en: "ℹ️ {id} is already authorized.",
    ko: "ℹ️ {id}은(는) 이미 허용 목록에 있습니다.",
  },
  grantOk: {
    zh: "✅ 已授权 {id}{label}，现在可以正常使用。",
    en: "✅ Authorized {id}{label} — they can use the bot now.",
    ko: "✅ {id}{label}의 권한을 허용했습니다.",
  },
  grantOkLabel: { zh: "（{label}）", en: " ({label})", ko: " ({label})" },
  revokeUsage: {
    zh: "用法: /revoke <chatId>",
    en: "Usage: /revoke <chatId>",
    ko: "사용법: /revoke <chatId>",
  },
  revokeSelf: {
    zh: "⛔ 不能移除你自己（会失去管理权限）。",
    en: "⛔ Cannot remove yourself (would lose admin).",
    ko: "⛔ 자기 자신은 제거할 수 없습니다.",
  },
  revokeNotIn: {
    zh: "ℹ️ {id} 不在授权列表。",
    en: "ℹ️ {id} is not authorized.",
    ko: "ℹ️ {id}은(는) 허용 목록에 없습니다.",
  },
  revokeLastAdmin: {
    zh: "⛔ 不能移除最后一个管理员。",
    en: "⛔ Cannot remove the last admin.",
    ko: "⛔ 마지막 관리자는 제거할 수 없습니다.",
  },
  revokeOk: {
    zh: "✅ 已移除 {id}。",
    en: "✅ Removed {id}.",
    ko: "✅ {id}을(를) 제거했습니다.",
  },
  adminUsage: {
    zh: "用法: /admin <chatId> 或 /admin off <chatId>",
    en: "Usage: /admin <chatId> or /admin off <chatId>",
    ko: "사용법: /admin <chatId> 또는 /admin off <chatId>",
  },
  adminSelf: {
    zh: "⛔ 不能取消自己的管理员。",
    en: "⛔ Cannot un-admin yourself.",
    ko: "⛔ 자신의 관리자 권한은 해제할 수 없습니다.",
  },
  adminNotAdmin: {
    zh: "ℹ️ {id} 不是管理员。",
    en: "ℹ️ {id} is not an admin.",
    ko: "ℹ️ {id}은(는) 관리자가 아닙니다.",
  },
  adminLastAdmin: {
    zh: "⛔ 不能移除最后一个管理员。",
    en: "⛔ Cannot remove the last admin.",
    ko: "⛔ 마지막 관리자는 해제할 수 없습니다.",
  },
  adminAlready: {
    zh: "ℹ️ {id} 已是管理员。",
    en: "ℹ️ {id} is already an admin.",
    ko: "ℹ️ {id}은(는) 이미 관리자입니다.",
  },
  adminOk: {
    zh: "✅ {id} 现在是管理员（已自动授权）。",
    en: "✅ {id} is now an admin (auto-authorized).",
    ko: "✅ {id}을(를) 관리자로 지정했습니다 (자동 허용됨).",
  },
  adminOffOk: {
    zh: "✅ 已取消 {id} 的管理员。",
    en: "✅ Removed admin from {id}.",
    ko: "✅ {id}의 관리자 권한을 해제했습니다.",
  },

  approvalTitle: {
    zh: "🔐 需要授权\n🛠 工具: {tool}\n📋 原因: {reason}\n\n请选择：",
    en: "🔐 Approval needed\n🛠 Tool: {tool}\n📋 Reason: {reason}\n\nChoose:",
    ko: "🔐 승인이 필요합니다\n🛠 도구: {tool}\n📋 사유: {reason}\n\n선택해 주세요:",
  },
  noReason: { zh: "无说明", en: "no reason given", ko: "설명 없음" },
  allowOnce: { zh: "✅ 允许一次", en: "✅ Allow once", ko: "✅ 한 번 허용" },
  reject: { zh: "❌ 拒绝", en: "❌ Reject", ko: "❌ 거부" },
  questionFreeTextHint: {
    zh: "\n\n（请直接回复文本作答）",
    en: "\n\n(Reply with a text message to answer)",
    ko: "\n\n(텍스트 메시지로 답장해 주세요)",
  },
  deniedQuestion: {
    zh: "⚠️ 只有提问者可以回答本题",
    en: "⚠️ Only the asker can answer this",
    ko: "⚠️ 질문한 사용자만 응답할 수 있습니다",
  },
  deniedApproval: {
    zh: "⚠️ 只有发起该授权的用户才能操作",
    en: "⚠️ Only the requester can act on this",
    ko: "⚠️ 요청한 사용자만 승인/거부할 수 있습니다",
  },
  submitted: { zh: "✅ 已提交", en: "✅ Submitted", ko: "✅ 제출되었습니다" },
  expiredAction: {
    zh: "⚠️ 该交互已过期或已取消。",
    en: "⚠️ This prompt has expired or was cancelled.",
    ko: "⚠️ 만료되었거나 취소된 요청입니다.",
  },
  deniedChat: { zh: "⛔ 未授权", en: "⛔ Not authorized", ko: "⛔ 권한 없음" },
  choiceExpired: {
    zh: "⚠️ 该选择已过期，请重新 /model 切换。",
    en: "⚠️ That choice has expired; run /model again.",
    ko: "⚠️ 선택이 만료되었습니다. /model을 다시 실행해 주세요.",
  },
  permReply: {
    zh: "✅ 已切换到权限 {name}",
    en: "✅ Switched to permission {name}",
    ko: "✅ 권한을 {name}(으)로 변경했습니다.",
  },

  stOnline: { zh: "在线 ✅", en: "Online ✅", ko: "온라인 ✅" },
  stSession: { zh: "会话: {label}", en: "Session: {label}", ko: "세션: {label}" },
  stModel: { zh: "📚 模型: {m}", en: "📚 Model: {m}", ko: "📚 모델: {m}" },
  stMode: { zh: "🎛 模式: {m}", en: "🎛 Mode: {m}", ko: "🎛 모드: {m}" },
  stLoad: { zh: "负载: {load}", en: "Load: {load}", ko: "부하: {load}" },
  stTokens: { zh: "📊 Token", en: "📊 Tokens", ko: "📊 토큰" },
  stInput: { zh: "输入: {v}", en: "Input: {v}", ko: "입력: {v}" },
  stOutput: { zh: "输出: {v}", en: "Output: {v}", ko: "출력: {v}" },
  stCacheRead: { zh: "缓存读: {v}", en: "Cache read: {v}", ko: "캐시 읽기: {v}" },
  stCacheWrite: { zh: "缓存写: {v}", en: "Cache write: {v}", ko: "캐시 쓰기: {v}" },
  stContext: { zh: "🧠 上下文 {pct}% ({used} / {total})", en: "🧠 Context {pct}% ({used} / {total})", ko: "🧠 컨텍스트 {pct}% ({used} / {total})" },
  stContextDetail: { zh: "  系统 {s} · 工具 {t} · 消息 {m}", en: "  system {s} · tools {t} · messages {m}", ko: "  시스템 {s} · 도구 {t} · 메시지 {m}" },
  stTurns: { zh: "📈 回合: {t} · 步骤: {m}", en: "📈 Turns: {t} · Steps: {m}", ko: "📈 턴: {t} · 스텝: {m}" },
  stNoSession: { zh: "（未创建）", en: "(not created)", ko: "(생성되지 않음)" },
  groupCmdDenied: {
    zh: "🔒 群组里只支持提问和查看状态。请私聊使用 {cmd}。",
    en: "🔒 Groups only support asking questions and viewing status. Use {cmd} in a private chat.",
    ko: "🔒 그룹에서는 질문과 상태 확인만 지원합니다. {cmd}은(는) 1:1 채팅에서 사용해 주세요.",
  },
  serviceUnavailable: {
    zh: "❌ 当前 DSH profile 未挂载所需服务（{service}）。",
    en: "❌ Required DSH service is not mounted in this profile ({service}).",
    ko: "❌ 현재 DSH 프로필에 필요한 서비스({service})가 없습니다.",
  },
};

/** Local-time log stamp: 2026-08-16 13:00:23 (server-local, no UTC Z). */
function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Load average, or "—" on platforms without it (Windows returns [0,0,0]). */
function loadLabel() {
  try {
    if (process.platform === "win32") return "—";
    const v = loadavg()[0];
    return Math.round(v * 100) / 100;
  } catch {
    return "—";
  }
}

/** Format a token count with k/M suffixes (e.g. 75557632 -> 75.6M). */
function fmtTokens(n) {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

/** Format milliseconds as a compact human duration (e.g. 5169396 -> 1h26m). */
function fmtMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}

/** Extract the text of a TG message's quoted original (reply_to_message). */
function quotedTextOf(msg) {
  const q = msg?.reply_to_message;
  if (!q) return "";
  const qtext = (q.text ?? q.caption ?? "").trim();
  if (qtext) return qtext;
  if (q.sticker) return "[sticker]";
  if (q.photo || q.video || q.animation || q.document) return "[media]";
  if (q.voice || q.audio) return "[audio]";
  if (q.location) return "[location]";
  if (q.poll) return "[poll]";
  return "";
}

/** Resolve where stdout points for the restart watchdog log redirect. */
function stdoutTarget() {
  if (process.platform !== "linux") return dshHomeLogPath;
  try {
    const target = readlinkSync("/proc/self/fd/1");
    if (target.startsWith("/") && target !== "/dev/null") return target;
  } catch {}
  return dshHomeLogPath;
}

/** Short opaque id that fits comfortably inside Telegram's 64-byte callback_data limit. */
function shortId() {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

export class Bridge {
  constructor(config, ctx = null) {
    this.config = config;
    this.ctx = ctx;

    this.chats = new Set([...(config.allowedUsers ?? []).map((u) => String(u.chatId))]);
    if (config.allowedChat && config.allowedChat !== "") this.chats.add(String(config.allowedChat));
    this.adminChats = new Set((config.adminChatIds ?? []).map((c) => String(c)));
    this.chatToLabel = new Map((config.allowedUsers ?? []).map((u) => [String(u.chatId), u.label ?? String(u.chatId)]));
    this.tg = createTelegramClient({
      tgApiBase: config.tgApiBase,
      botToken: config.botToken,
      timeoutMs: config.tgTimeoutMs,
    });

    this.state = {
      offset: 0,
      sessionId: null,             // legacy field, kept for migration
      lastTurnEndSeq: 0,
      perUserSessions: {},         // chatId -> { sessions, current }
      chatLangs: {},               // chatId -> last seen from.language_code (survives restarts)
    };

    // Live in-process interactive prompts awaiting Telegram user response.
    this.pendingApprovals = new Map();   // key -> { resolve, tgMsgId, chatId, askerId }
    this.pendingQuestions = new Map();   // key -> { resolve, tgMsgId, chatId, askerId, question }
    this.pendingTextQuestion = new Map(); // chatId -> { resolve, askerId, question }

    this.updateQueue = [];
    this.queueBusy = false;

    this.pollAbort = new AbortController();
    this.chatState = new Map();    // chatId -> { typingTimer, finalText, sentText, progressMsgId, toolLog, lastTurnEndSeq, askerId, language }
    this.pendingReplies = new Map(); // sessionId -> count of queued TG-initiated turns awaiting reply

    // Pending model-switch choices awaiting the user to pick a reasoning effort.
    // key -> { chatId, clickerId, sessionId, provider, model, name, efforts }
    this.pendingEffortChoice = new Map();

    this.stopped = false;
    this.load();
    if (this.state.sessionId) {
      const legacyChat = [...this.chats][0];
      if (legacyChat && !this.state.perUserSessions[legacyChat]) {
        this.state.perUserSessions[legacyChat] = { sessions: [this.state.sessionId], current: this.state.sessionId };
        this.save();
        this.log("migrated legacy session", this.state.sessionId, "to chat", legacyChat);
      }
    }
  }

  /** Lookup an optional Cordis Host service dynamically. */
  svc(serviceName) {
    try { return this.ctx?.get(serviceName); } catch { return undefined; }
  }

  /** Require a Cordis Host service or throw a descriptive error. */
  requireSvc(serviceName) {
    const s = this.svc(serviceName);
    if (s === undefined) throw new Error(`missing DSH service: ${serviceName}`);
    return s;
  }

  /** Apply access-related config in place without recreating the poller. */
  applyAccessConfig(cfg) {
    this.config = { ...this.config, ...cfg };
    const allowedUsers = cfg.allowedUsers ?? this.config.allowedUsers ?? [];
    const allowedChat = cfg.allowedChat ?? this.config.allowedChat ?? "";
    const adminChatIds = cfg.adminChatIds ?? this.config.adminChatIds ?? [];
    const chats = new Set(allowedUsers.map((u) => String(u.chatId)));
    if (allowedChat && allowedChat !== "") chats.add(String(allowedChat));
    this.chats = chats;
    this.adminChats = new Set(adminChatIds.map((c) => String(c)));
    this.chatToLabel = new Map(allowedUsers.map((u) => [String(u.chatId), u.label ?? String(u.chatId)]));
    this.log("access config applied: chats=", [...chats], "admins=", [...this.adminChats]);
  }

  log(...a) {
    console.log(ts(), "[tg-bridge]", ...a);
  }

  /** Chat language: "ko" for Korean, "en" for English, "zh" otherwise. */
  lang(chat) {
    const key = String(chat);
    const code = this.runtime(chat).language ?? this.state.chatLangs?.[key];
    const l = String(code ?? "").toLowerCase();
    if (l.startsWith("ko")) return "ko";
    if (l.startsWith("en")) return "en";
    return "zh";
  }

  /** Localized UI string for a chat, with {var} substitution. */
  t(chat, key, vars = {}) {
    const entry = I18N[key];
    if (!entry) return key;
    const l = this.lang(chat);
    let s = entry[l] ?? entry.en ?? entry.zh;
    for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
    return s;
  }

  // ---------- state persistence ----------

  save() {
    try {
      writeFileSync(this.config.stateFile, JSON.stringify(this.state));
    } catch (e) {
      this.log("state save failed:", e.message);
    }
  }

  load() {
    try {
      const j = JSON.parse(readFileSync(this.config.stateFile, "utf8"));
      delete j.pQuestions;
      delete j.pApprovals;
      Object.assign(this.state, j);
    } catch (e) {
      if (e?.code !== "ENOENT") this.log("state load failed:", e.message);
    }
  }

  // ---------- DSH 0.4.x in-process Host operations ----------

  timeoutSignal() {
    return AbortSignal.timeout(this.config.dshTimeoutMs);
  }

  async listSessions() {
    const sc = this.svc("sessionController");
    if (sc) {
      const res = await sc.list({}, this.timeoutSignal());
      return res?.items ?? [];
    }
    const query = this.svc("sessionQuery");
    if (query) {
      const records = await query.listSessions(this.timeoutSignal());
      return records.map((rec) => ({
        sessionId: rec.header.id,
        updatedAt: rec.header.createdAt,
        running: this.svc("agents")?.get(rec.header.id)?.status === "running",
        blank: false,
      }));
    }
    throw new Error("sessionController unavailable");
  }

  async createSession({ title, agentPreset } = {}) {
    const sc = this.requireSvc("sessionController");
    const req = {};
    if (agentPreset) req.agentPreset = agentPreset;
    const created = await sc.create(req);
    if (title && created?.sessionId) {
      try { await sc.rename({ sessionId: created.sessionId, title }); } catch {}
    }
    return created;
  }

  async promptSession(sessionId, text) {
    const sc = this.requireSvc("sessionController");
    return sc.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: "queue",
      content: [{ type: "text", text }],
    }, this.timeoutSignal());
  }

  async renameSession(sessionId, title) {
    const sc = this.requireSvc("sessionController");
    return sc.rename({ sessionId, title });
  }

  async getModelCatalog() {
    const mc = this.svc("modelController");
    if (mc) return mc.catalog();
    const llm = this.svc("llm");
    if (!llm) throw new Error("modelController/llm unavailable");
    const providers = llm.listProviders();
    const groups = [];
    for (const p of providers) {
      try {
        const models = await llm.listModels(p.id);
        const entries = [];
        for (const m of models) {
          const info = await llm.resolveModelInfo(p.id, m.id).catch(() => null);
          entries.push({
            id: m.id,
            name: m.name ?? m.id,
            ...(info?.reasoning ? { reasoning: info.reasoning } : {}),
          });
        }
        if (entries.length) groups.push({ id: p.id, name: p.name ?? p.id, models: entries });
      } catch {}
    }
    return { groups };
  }

  async getSessionCurrentModel(sessionId) {
    const agent = this.svc("agents")?.get(sessionId);
    if (agent) {
      const cur = agent.model?.current?.();
      if (cur) return cur;
    }
    const proj = await this.getSessionProjections(sessionId).catch(() => null);
    const ms = proj?.modelSelection;
    if (ms?.selected) return ms.selected;
    if (ms?.lastRequest) return ms.lastRequest;
    return this.svc("agentDefaultModel")?.currentSelection?.() ?? null;
  }

  async selectSessionModel(sessionId, { provider, model, reasoningEffort }) {
    const sc = this.requireSvc("sessionController");
    const req = { sessionId, provider, model };
    if (reasoningEffort) req.reasoningEffort = reasoningEffort;
    return sc.selectModel(req);
  }

  async listAgentPresets() {
    const ap = this.svc("agentPresets");
    if (!ap) return [];
    const res = await ap.remoteExportList();
    return (res?.presets ?? []).filter((p) => !p.broken);
  }

  async getSessionProjections(sessionId) {
    const live = this.svc("sessions")?.get(sessionId);
    const sp = this.svc("sessionProjections");
    if (live && sp) {
      const snap = sp.getProjections(live);
      if (snap && !("error" in snap)) return snap.values ?? {};
    }
    const sc = this.svc("sessionController");
    if (sc) {
      const res = await sc.projections({ sessionId }, this.timeoutSignal());
      if (res && res.values) return res.values;
    }
    return null;
  }

  async resolveLiveSession(sessionId) {
    const sessions = this.svc("sessions");
    let session = sessions?.get(sessionId);
    if (session) return session;
    const sc = this.svc("sessionController");
    if (sc) {
      const res = await sc.resolveAgent(sessionId);
      if (res && !("error" in res)) return res.agent?.session ?? sessions?.get(sessionId) ?? null;
    }
    return null;
  }

  /** Whether a chat is allowed to talk to this bot. */
  isAllowed(chat) {
    return this.chats.has(String(chat));
  }

  /** Whether a chat is an administrator (sees/uses every user's sessions). */
  isAdmin(chat) {
    return this.adminChats.has(String(chat));
  }

  /** Whether a message should be acted on (private: always; group: @mention or reply to bot). */
  shouldHandleMessage(msg) {
    if (!msg) return false;
    if (msg.from?.is_bot) return false;
    const chatType = msg.chat?.type;
    const isGroup = chatType === "group" || chatType === "supergroup" || String(msg.chat?.id).startsWith("-");
    if (!isGroup) return true;
    const myId = this.tg?.myId;
    if (msg.reply_to_message?.from?.is_bot) return true;
    const entities = msg.entities ?? [];
    for (const e of entities) {
      if (e.type === "mention" && e.offset === 0) return true;
      if (e.type === "bot_command" && e.offset === 0) return true;
    }
    if (myId && msg.text?.includes(`@${myId}`)) return true;
    return false;
  }

  /** Get (or create) the per-chat session bookkeeping entry. */
  chatEntry(chat) {
    const key = String(chat);
    if (!this.state.perUserSessions[key]) this.state.perUserSessions[key] = { sessions: [], current: null };
    return this.state.perUserSessions[key];
  }

  /** Resolve the session id a chat should use (its own current, or fresh). */
  async ensureSession(chat) {
    const entry = this.chatEntry(chat);
    if (entry.current) return entry.current;
    const display = (await this.chatDisplayName(String(chat))) ?? this.chatToLabel.get(String(chat)) ?? chat;
    const created = await this.createSession({ title: `TG ${display}` });
    entry.current = created.sessionId;
    if (!entry.sessions.includes(created.sessionId)) entry.sessions.push(created.sessionId);
    this.runtime(chat).lastTurnEndSeq = 0;
    this.save();
    this.log("created session", created.sessionId, "for chat", chat);
    return created.sessionId;
  }

  // ---------- sending ----------

  splitText(s, n = MESSAGE_LIMIT) {
    if (s.length <= n) return [s];
    const out = [];
    let cur = "";
    for (const line of s.split("\n")) {
      if (cur && cur.length + line.length + 1 > n) { out.push(cur); cur = line; }
      else cur = cur ? cur + "\n" + line : line;
      while (cur.length > n) { out.push(cur.slice(0, n)); cur = cur.slice(n); }
    }
    if (cur) out.push(cur);
    return out;
  }

  async send(chat, text) {
    const chunks = this.splitText(formatForTelegram(text));
    for (const c of chunks) {
      try {
        const r = await this.tg.call("sendMessage", {
          chat_id: chat, text: c, parse_mode: "MarkdownV2", disable_web_page_preview: true,
        });
        this.log("sent md msg_id", r.message_id);
      } catch (e) {
        this.log("markdown rejected, plain fallback:", e.message);
        const r = await this.tg.call("sendMessage", {
          chat_id: chat, text: unescapeMarkdownV2(c), disable_web_page_preview: true,
        });
        this.log("sent plain msg_id", r.message_id);
      }
    }
  }

  // ---------- typing indicator ----------

  runtime(chat) {
    const key = String(chat);
    let r = this.chatState.get(key);
    if (!r) {
      r = { typingTimer: null, finalText: null, sentText: false, progressMsgId: null, toolLog: [], lastTurnEndSeq: 0 };
      this.chatState.set(key, r);
    }
    return r;
  }

  startTyping(chat) {
    const r = this.runtime(chat);
    this.stopTyping(chat);
    const fire = async () => { try { await this.tg.call("sendChatAction", { chat_id: chat, action: "typing" }); } catch {} };
    fire();
    r.typingTimer = setInterval(fire, 4000);
  }

  stopTyping(chat) {
    const r = this.runtime(chat);
    if (r.typingTimer) { clearInterval(r.typingTimer); r.typingTimer = null; }
  }

  // ---------- Host Cordis event & waterfall handlers ----------

  /** Resolve which chat owns a session id (reverse of perUserSessions). */
  chatForSession(sid) {
    if (!sid) return null;
    for (const [chat, entry] of Object.entries(this.state.perUserSessions ?? {})) {
      if (entry.sessions?.includes(sid) || entry.current === sid) return chat;
    }
    return null;
  }

  /** Handle DSH Host `session/event` notifications. */
  async onSessionEvent(session, ev) {
    if (this.stopped || !session || !ev) return;
    const sid = session.id;
    const chat = this.chatForSession(sid);
    if (!chat) return;
    const r = this.runtime(chat);
    const ours = (this.pendingReplies.get(sid) ?? 0) > 0;
    try {
      switch (ev.type) {
        case "turn/start":
          if (ours) {
            r.finalText = null;
            r.sentText = false;
            r.toolLog.length = 0;
            r.progressMsgId = null;
            this.startTyping(chat);
          }
          break;
        case "turn/end":
          this.stopTyping(chat);
          this.state.lastTurnEndSeq = ev.seq ?? this.state.lastTurnEndSeq;
          r.lastTurnEndSeq = ev.seq ?? r.lastTurnEndSeq;
          if (ours) {
            const left = (this.pendingReplies.get(sid) ?? 1) - 1;
            if (left <= 0) this.pendingReplies.delete(sid);
            else this.pendingReplies.set(sid, left);
          }
          this.save();
          if (!ours) break;
          try {
            if (!r.sentText) {
              this.log("no text streamed via event, running fallback reply");
              await this.fallbackReply(chat, session);
            }
          } finally {
            if (r.progressMsgId) {
              try { await this.tg.call("deleteMessage", { chat_id: chat, message_id: r.progressMsgId }); } catch {}
              r.progressMsgId = null;
            }
          }
          break;
        case "tool/call": {
          if (!ours) break;
          const toolName = ev.data?.name ?? "?";
          const a = ev.data?.arguments;
          let args = "";
          try { args = typeof a === "string" ? a : JSON.stringify(a ?? {}); } catch { args = String(a ?? ""); }
          args = args.replace(/\s+/g, " ").slice(0, 60);
          r.toolLog.push(`${toolName} ${args}`.trim());
          if (r.toolLog.length > 3) r.toolLog.shift();
          const line = "🛠 " + r.toolLog.join("\n");
          try {
            if (r.progressMsgId) {
              await this.tg.call("editMessageText", { chat_id: chat, message_id: r.progressMsgId, text: line });
            } else {
              const m = await this.tg.call("sendMessage", { chat_id: chat, text: line });
              r.progressMsgId = m.message_id;
            }
          } catch {}
          break;
        }
        case "assistant/message": {
          if (!ours) break;
          const content = ev.data?.message?.content ?? [];
          const txt = content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("").trim();
          if (txt) {
            r.finalText = txt;
            r.sentText = true;
            this.log("sending assistant text, len", txt.length);
            await this.send(chat, txt);
          }
          break;
        }
      }
    } catch (e) {
      this.log("session/event handler err:", e?.message ?? e);
    }
  }

  /**
   * Intercept `approval/request` waterfall for TG-initiated turns.
   * Non-TG turns pass straight through to `next()` (Web/Desktop UI).
   */
  async onApprovalRequest(req, next) {
    if (this.stopped) return next();
    const sid = req?.agent?.id;
    if (!sid || (this.pendingReplies.get(sid) ?? 0) <= 0) return next();
    const chat = this.chatForSession(sid);
    if (!chat) return next();
    if (req.signal?.aborted) return "cancelled";

    const r = this.runtime(chat);
    const key = shortId();
    this.log("approval requested:", req.toolName, "|", (req.reason ?? "").slice(0, 60));

    let msg;
    try {
      msg = await this.tg.call("sendMessage", {
        chat_id: chat,
        text: this.t(chat, "approvalTitle", {
          tool: req.toolName ?? "?",
          reason: req.reason ?? this.t(chat, "noReason"),
        }),
        reply_markup: JSON.stringify({
          inline_keyboard: [[
            { text: this.t(chat, "allowOnce"), callback_data: `app:${key}:allow` },
            { text: this.t(chat, "reject"), callback_data: `app:${key}:reject` },
          ]],
        }),
      });
    } catch (e) {
      this.log("approval sendMessage failed, falling back to next():", e?.message ?? e);
      return next();
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        this.pendingApprovals.delete(key);
        req.signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        finish("cancelled");
        this.tg.call("editMessageText", {
          chat_id: chat, message_id: msg.message_id, text: this.t(chat, "expiredAction"),
        }).catch(() => {});
      };
      req.signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(key, {
        resolve: finish,
        tgMsgId: msg.message_id,
        chatId: chat,
        askerId: r.askerId,
      });
    });
  }

  /**
   * Intercept `user-questions/request` waterfall for TG-initiated turns.
   * Supports both option-button questions and free-text questions, including multi-question batches.
   */
  async onUserQuestionRequest(req, next) {
    if (this.stopped) return next();
    const sid = req?.agent?.id;
    if (!sid || (this.pendingReplies.get(sid) ?? 0) <= 0) return next();
    const chat = this.chatForSession(sid);
    if (!chat) return next();
    const questions = req?.questions ?? [];
    if (questions.length === 0) return next();
    if (req.signal?.aborted) throw new Error("aborted");

    const r = this.runtime(chat);
    const answers = [];

    for (const q of questions) {
      if (req.signal?.aborted || this.stopped) throw new Error("aborted");
      const answerItem = await this.askOneQuestion(chat, r.askerId, q, req.signal);
      answers.push(answerItem);
    }

    return { answers };
  }

  async askOneQuestion(chat, askerId, q, signal) {
    const header = q.header ? `[${q.header}]\n` : "";
    const detail = q.detail ? `\n\n${q.detail.slice(0, 1500)}` : "";
    const options = q.options ?? [];

    if (options.length > 0) {
      const key = shortId();
      const keyboard = options.map((o, i) => [{
        text: o.label,
        callback_data: `q:${key}:${i}`,
      }]);
      const msg = await this.tg.call("sendMessage", {
        chat_id: chat,
        text: `❓ ${header}${q.question}${detail}`,
        reply_markup: JSON.stringify({ inline_keyboard: keyboard }),
      });
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err, item) => {
          if (settled) return;
          settled = true;
          this.pendingQuestions.delete(key);
          signal?.removeEventListener("abort", onAbort);
          if (err) reject(err);
          else resolve(item);
        };
        const onAbort = () => {
          finish(new Error("aborted"));
          this.tg.call("editMessageText", {
            chat_id: chat, message_id: msg.message_id, text: this.t(chat, "expiredAction"),
          }).catch(() => {});
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.pendingQuestions.set(key, {
          resolve: (item) => finish(null, item),
          reject: (err) => finish(err),
          tgMsgId: msg.message_id,
          chatId: chat,
          askerId,
          question: q,
        });
      });
    }

    // Free-text question (no options): wait for the next text reply in this chat.
    await this.tg.call("sendMessage", {
      chat_id: chat,
      text: `❓ ${header}${q.question}${detail}${this.t(chat, "questionFreeTextHint")}`,
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, item) => {
        if (settled) return;
        settled = true;
        if (this.pendingTextQuestion.get(String(chat))?.reject === fail) {
          this.pendingTextQuestion.delete(String(chat));
        }
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(item);
      };
      const fail = (err) => finish(err);
      const onAbort = () => finish(new Error("aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingTextQuestion.set(String(chat), {
        resolve: (text) => finish(null, { id: q.id, selected: [], custom: text }),
        reject: fail,
        askerId,
        question: q,
      });
    });
  }

  async fallbackReply(chat, liveSession = null) {
    try {
      const entry = this.chatEntry(chat);
      const sid = entry.current;
      if (!sid) return;
      let events = null;
      const session = liveSession ?? this.svc("sessions")?.get(sid);
      if (session?.snapshotEvents) {
        events = session.snapshotEvents(0);
      } else {
        const sc = this.svc("sessionController");
        if (sc) {
          const page = await sc.events({ sessionId: sid, limit: 50 }, this.timeoutSignal());
          events = page?.events ?? [];
        }
      }
      if (!events) return;
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]?.event ?? events[i];
        if (!ev) continue;
        if (ev.type === "assistant/message") {
          const c = ev.data?.message?.content ?? [];
          const hasTool = c.some((b) => b.type === "tool-call");
          const txt = c.filter((b) => b.type === "text").map((b) => b.text ?? "").join("").trim();
          if (txt && !hasTool) { await this.send(chat, txt); return; }
        }
        if (ev.type === "turn/start") return;
      }
    } catch (e) {
      this.log("fallback reply err:", e?.message ?? e);
    }
  }

  // ---------- session management (TG commands) ----------

  async sessionLabel(sid) {
    let title = "";
    try {
      const items = await this.listSessions();
      const found = items?.find((s) => s.sessionId === sid);
      title = found?.projections?.values?.title ?? "";
    } catch {}
    return title && title !== "" ? `${title} (${sid})` : sid;
  }

  visibleSessionsFor(chat) {
    const entry = this.chatEntry(chat);
    const own = entry.sessions ?? [];
    if (!this.isAdmin(chat)) return { ids: own, all: false };
    return { ids: null, all: true };
  }

  async handleSessionsCommand(chat) {
    const { ids, all } = this.visibleSessionsFor(chat);
    const items = await this.listSessions();
    const visible = all ? items : items.filter((s) => ids.includes(s.sessionId));
    if (visible.length === 0) {
      await this.send(chat, this.t(chat, "noSessions"));
      return;
    }
    const entry = this.chatEntry(chat);
    const current = entry.current;
    const ownerBySession = new Map();
    if (all) {
      for (const [chatId, e] of Object.entries(this.state.perUserSessions ?? {})) {
        for (const sid of e.sessions ?? []) ownerBySession.set(sid, chatId);
      }
    }
    const presets = await this.listAgentPresets().catch(() => []);
    const presetName = new Map(presets.map((p) => [p.id, p.name ?? p.id]));
    const lines = visible.map((s, i) => {
      const mark = s.sessionId === current ? "✅" : `${i + 1}`;
      const run = s.running ? " 🔄" : "";
      const blank = s.blank ? (this.lang(chat) === "zh" ? " (空)" : this.lang(chat) === "ko" ? " (비어 있음)" : " (empty)") : "";
      const title = s.projections?.values?.title;
      const label = title && title !== "" ? title : s.sessionId.slice(0, 20);
      const presetId = s.projections?.values?.agentPreset ?? s.agentPreset;
      const preset = presetId ? `[${this.lang(chat) === "zh" ? (presetName.get(presetId) ?? presetId) : presetId}]` : "";
      let src = "";
      if (all) {
        const owner = ownerBySession.get(s.sessionId);
        src = owner ? this.t(chat, "srcTg", { label: this.chatToLabel.get(owner) ?? owner }) : this.t(chat, "srcWeb");
      }
      return `${mark}. ${label}${run}${blank}${preset}${src ? " " + src : ""}\n   ${s.sessionId}`;
    });
    const owner = all ? this.t(chat, "sessionsOwner") : "";
    await this.send(chat, `${this.t(chat, "sessionsHeader", { n: visible.length, owner })}\n\n${lines.join("\n")}\n\n${this.t(chat, "sessionsHint")}`);
  }

  async handleUseCommand(chat, arg) {
    const target = String(arg ?? "").trim();
    const entry = this.chatEntry(chat);
    if (target === "" || target === "new") {
      const presets = await this.listAgentPresets().catch(() => []);
      if (presets.length === 0) {
        entry.current = null;
        this.save();
        const sid = await this.ensureSession(chat);
        await this.send(chat, this.t(chat, "useCreated", { sid }));
        return;
      }
      const keyboard = presets.map((p) => [{
        text: this.presetLabel(chat, p),
        callback_data: `newmode:${p.id}`,
      }]);
      await this.tg.call("sendMessage", {
        chat_id: chat,
        text: this.t(chat, "useNewPickMode"),
        reply_markup: JSON.stringify({ inline_keyboard: keyboard }),
      });
      return;
    }
    const { ids, all } = this.visibleSessionsFor(chat);
    const items = await this.listSessions();
    const visible = all ? items : items.filter((s) => ids.includes(s.sessionId));
    let found = null;
    if (/^\d+$/.test(target)) {
      const idx = parseInt(target, 10) - 1;
      found = visible[idx] ?? null;
    } else {
      const t = target.toLowerCase();
      const matches = visible.filter((s) => {
        const title = (s.projections?.values?.title ?? "").toLowerCase();
        return s.sessionId === target
          || s.sessionId.toLowerCase().startsWith(t)
          || (title !== "" && title.includes(t));
      });
      if (matches.length === 1) found = matches[0];
      else if (matches.length > 1) {
        const lines = matches.map((s) => {
          const i = visible.indexOf(s) + 1;
          const title = s.projections?.values?.title;
          const label = title && title !== "" ? title : s.sessionId.slice(0, 20);
          return `${i}. ${label}\n   ${s.sessionId}`;
        });
        await this.send(chat, this.t(chat, "useAmbiguous", { target, n: matches.length, list: lines.join("\n") }));
        return;
      }
    }
    if (!found) {
      await this.send(chat, this.t(chat, "useNotFound", { target }));
      return;
    }
    entry.current = found.sessionId;
    this.state.lastTurnEndSeq = 0;
    this.runtime(chat).lastTurnEndSeq = 0;
    this.save();
    const label = await this.sessionLabel(found.sessionId);
    await this.send(chat, this.t(chat, "useSwitched", { label }));
  }

  // ---------- permission management (TG commands) ----------

  async handlePermissionCommand(chat, arg) {
    const pp = this.svc("permissionPresets");
    if (!pp) {
      await this.send(chat, this.t(chat, "permUnavailable"));
      return;
    }
    const names = [...pp.names];
    const raw = String(arg ?? "").trim();

    if (raw.startsWith("default")) {
      const presetName = raw.slice("default".length).trim();
      if (!presetName) {
        await this.send(chat, this.t(chat, "permDefault", { p: pp.defaultPreset ?? "?", names: names.join(", ") }));
        return;
      }
      if (!names.includes(presetName)) {
        await this.send(chat, this.t(chat, "permUnknown", { name: presetName, names: names.join(", ") }));
        return;
      }
      const settings = this.svc("settings");
      if (!settings) {
        await this.send(chat, this.t(chat, "persistUnready"));
        return;
      }
      await settings.update("permission", { defaultPreset: presetName });
      await this.send(chat, this.t(chat, "permDefaultSet", { name: presetName }));
      return;
    }

    const entry = this.chatEntry(chat);
    const sid = entry.current ?? (await this.ensureSession(chat));
    const session = await this.resolveLiveSession(sid);
    if (!session) {
      await this.send(chat, this.t(chat, "permNoSession", { sid }));
      return;
    }
    if (!raw) {
      const current = pp.current(session);
      const keyboard = names.map((presetName) => [{
        text: (presetName === current ? "✅ " : "") + presetName,
        callback_data: `perm:${presetName}`,
      }]);
      let label = sid;
      try {
        const items = await this.listSessions();
        const found = items?.find((s) => s.sessionId === sid);
        const title = found?.projections?.values?.title;
        if (title && title !== "") label = title;
      } catch {}
      await this.tg.call("sendMessage", {
        chat_id: chat,
        text: this.t(chat, "permTitle", { p: current, label }),
        reply_markup: JSON.stringify({ inline_keyboard: keyboard }),
      });
      return;
    }
    if (!names.includes(raw)) {
      await this.send(chat, this.t(chat, "permUnknown", { name: raw, names: names.join(", ") }));
      return;
    }
    pp.set(session, raw);
    await this.send(chat, this.t(chat, "permSwitched", { name: raw }));
  }

  // ---------- model management (TG commands) ----------

  async handleModelsCommand(chat) {
    const sid = this.chatEntry(chat).current ?? (await this.ensureSession(chat));
    const [catalog, current] = await Promise.all([
      this.getModelCatalog(),
      this.getSessionCurrentModel(sid).catch(() => null),
    ]);
    const groups = catalog?.groups ?? [];
    let n = 0;
    const lines = [this.t(chat, "modelsTitle")];
    for (const g of groups) {
      lines.push(`\n▎${g.name ?? g.id}`);
      for (const m of g.models ?? []) {
        n++;
        const isCur = current && current.provider === g.id && current.model === m.id;
        lines.push(`${isCur ? "✅ " : ""}${n}. ${m.name ?? m.id}${isCur ? this.t(chat, "modelsCurrentMark") : ""}`);
      }
    }
    const curText = current ? `${current.provider}/${current.model}` : this.t(chat, "unknown");
    const effText = current?.reasoningEffort ? this.t(chat, "modelsEffort", { eff: current.reasoningEffort }) : "";
    lines.push(`\n${this.t(chat, "modelsCurrent", { cur: curText })}${effText}`);
    await this.send(chat, lines.join("\n"));
  }

  async handleModelCommand(chat, arg, fromId) {
    const target = String(arg ?? "").trim();
    if (!/^\d+$/.test(target)) {
      await this.send(chat, this.t(chat, "modelUsage"));
      return;
    }
    const idx = parseInt(target, 10) - 1;
    const catalog = await this.getModelCatalog();
    const groups = catalog?.groups ?? [];
    let n = 0;
    let hit = null;
    outer:
    for (const g of groups) {
      for (const m of g.models ?? []) {
        if (n === idx) { hit = { provider: g.id, model: m.id, name: m.name ?? m.id, reasoning: m.reasoning }; break outer; }
        n++;
      }
    }
    if (!hit) {
      await this.send(chat, this.t(chat, "modelNoNum", { target }));
      return;
    }
    const sid = this.chatEntry(chat).current ?? (await this.ensureSession(chat));
    try {
      const current = await this.getSessionCurrentModel(sid).catch(() => null);
      const curEff = current?.reasoningEffort;
      const supportedEfforts = hit.reasoning?.efforts ?? [];

      if (supportedEfforts.length === 0) {
        const text = await this.performModelSwitch(chat, sid, hit, undefined);
        await this.send(chat, text);
        return;
      }

      const key = shortId();
      const choice = { chatId: chat, clickerId: fromId, sessionId: sid, provider: hit.provider, model: hit.model, name: hit.name, efforts: supportedEfforts };
      this.pendingEffortChoice.set(key, choice);
      const buttons = supportedEfforts.map((e) => [{
        text: (e.id === curEff ? "✅ " : "") + e.id,
        callback_data: `effopt:${key}:${e.id}`,
      }]);
      await this.tg.call("sendMessage", {
        chat_id: chat,
        text: this.t(chat, "modelEffortPrompt", { name: hit.name }),
        reply_markup: JSON.stringify({ inline_keyboard: buttons }),
      });
    } catch (e) {
      await this.send(chat, this.t(chat, "modelFailed", { err: e.message }));
    }
  }

  async performModelSwitch(chat, sid, hit, effort) {
    try {
      const res = await this.selectSessionModel(sid, {
        provider: hit.provider,
        model: hit.model,
        reasoningEffort: effort,
      });
      const eff = res?.selected?.reasoningEffort;
      const effText = eff ? this.t(chat, "modelSwitchedEff", { eff }) : "";
      return this.t(chat, "modelSwitched", { name: hit.name, provider: hit.provider, eff: effText });
    } catch (e) {
      return this.t(chat, "modelFailed", { err: e.message });
    }
  }

  presetLabel(chat, preset) {
    if (!preset) return "";
    return this.lang(chat) === "zh" ? (preset.name ?? preset.id) : preset.id;
  }

  async createSessionWithPreset(chat, presetId) {
    const entry = this.chatEntry(chat);
    const display = (await this.chatDisplayName(String(chat))) ?? this.chatToLabel.get(String(chat)) ?? chat;
    const created = await this.createSession({ title: `TG ${display}`, agentPreset: presetId });
    entry.current = created.sessionId;
    if (!entry.sessions.includes(created.sessionId)) entry.sessions.push(created.sessionId);
    this.state.lastTurnEndSeq = 0;
    this.runtime(chat).lastTurnEndSeq = 0;
    this.save();
    this.log("created session", created.sessionId, "preset", presetId, "for chat", chat);
    return created.sessionId;
  }

  async handleRenameCommand(chat, arg) {
    const raw = String(arg ?? "").trim();
    if (!raw) { await this.send(chat, this.t(chat, "renameUsage")); return; }
    const sid = this.chatEntry(chat).current ?? (await this.ensureSession(chat));
    try {
      const res = await this.renameSession(sid, raw);
      await this.send(chat, this.t(chat, "renameOk", { title: res?.title ?? raw }));
    } catch (e) {
      await this.send(chat, this.t(chat, "renameFailed", { err: e.message }));
    }
  }

  async handleEffortCommand(chat) {
    const sid = this.chatEntry(chat).current ?? (await this.ensureSession(chat));
    const current = await this.getSessionCurrentModel(sid).catch(() => null);
    if (!current) {
      await this.send(chat, this.t(chat, "effortNoModel"));
      return;
    }
    const catalog = await this.getModelCatalog();
    const group = (catalog?.groups ?? []).find((g) => g.id === current.provider);
    const model = (group?.models ?? []).find((m) => m.id === current.model);
    const efforts = (model?.reasoning?.efforts ?? []).map((e) => e.id);

    const effText = current.reasoningEffort ?? this.t(chat, "effortUnset");
    if (!efforts.length) {
      await this.send(chat, this.t(chat, "effortNoSupport", { model: `${current.provider}/${current.model}`, eff: effText }));
      return;
    }
    const keyboard = efforts.map((effName) => [{
      text: (effName === effText ? "✅ " : "") + effName,
      callback_data: `eff:${effName}`,
    }]);
    await this.tg.call("sendMessage", {
      chat_id: chat,
      text: this.t(chat, "effortTitle", { model: `${current.provider}/${current.model}`, eff: effText }),
      reply_markup: JSON.stringify({ inline_keyboard: keyboard }),
    });
  }

  // ---------- status & restart ----------

  async buildStatusText(chat) {
    const entry = this.chatEntry(chat);
    const sid = entry.current ?? null;
    const label = sid === null ? this.t(chat, "stNoSession") : await this.sessionLabel(sid);
    const lines = [`${this.t(chat, "stOnline")}\n${this.t(chat, "stSession", { label })}\n${this.t(chat, "stLoad", { load: loadLabel() })}`];
    if (sid !== null) {
      try {
        const [proj, cur, presets] = await Promise.all([
          this.getSessionProjections(sid).catch(() => null),
          this.getSessionCurrentModel(sid).catch(() => null),
          this.listAgentPresets().catch(() => []),
        ]);
        if (cur) {
          const modelText = `${cur.provider}/${cur.model}${cur.reasoningEffort ? ` (${cur.reasoningEffort})` : ""}`;
          lines.push(this.t(chat, "stModel", { m: modelText }));
        }
        const presetId = proj?.agentPreset;
        if (presetId) {
          const presetName = presets.find((p) => p.id === presetId)?.name;
          lines.push(this.t(chat, "stMode", { m: this.lang(chat) === "zh" ? (presetName ?? presetId) : presetId }));
        }
        if (proj) {
          const tu = proj.tokenUsage;
          if (tu) {
            lines.push("");
            lines.push(this.t(chat, "stTokens"));
            lines.push(this.t(chat, "stInput", { v: fmtTokens(tu.uncachedInputTokens) }));
            lines.push(this.t(chat, "stOutput", { v: fmtTokens(tu.outputTokens) }));
            lines.push(this.t(chat, "stCacheRead", { v: fmtTokens(tu.cacheReadTokens) }));
            if (tu.cacheWriteTokens) lines.push(this.t(chat, "stCacheWrite", { v: fmtTokens(tu.cacheWriteTokens) }));
          }
          const cp = proj.contextPressure;
          if (cp && cp.contextWindow) {
            lines.push("");
            lines.push(this.t(chat, "stContext", {
              pct: Math.round((cp.pressureTokens / cp.contextWindow) * 100),
              used: fmtTokens(cp.pressureTokens), total: fmtTokens(cp.contextWindow),
            }));
            const cb = proj.contextBreakdown;
            if (cb) {
              lines.push(this.t(chat, "stContextDetail", {
                s: fmtTokens(cb.systemTokens), t: fmtTokens(cb.toolsTokens), m: fmtTokens(cb.messageTokens),
              }));
            }
          }
          const ss = proj.sessionStats;
          if (ss) {
            lines.push("");
            lines.push(this.t(chat, "stTurns", { t: ss.turns, m: ss.steps }));
            lines.push(`LLM ${fmtMs(ss.llmMs)} · Tool ${fmtMs(ss.toolMs)} · Decode ${fmtTokens(ss.decodeTokens)} tok`);
          }
          const perms = proj.permissions;
          if (perms?.currentValue) lines.push(`\n🔐 ${perms.currentValue}`);
        }
      } catch {}
    }
    return lines.join("\n");
  }

  async handleRestartCommand(chat) {
    if (!this.isAdmin(chat)) {
      await this.send(chat, this.t(chat, "restartDenied"));
      return;
    }
    if (this.svc("profileContext")?.name === "desktop") {
      await this.send(chat, this.t(chat, "restartDesktopUnsupported"));
      return;
    }
    if (this.state.restartPending) {
      this.log("restart refused: restart already in progress (marker set)");
      await this.send(chat, this.t(chat, "restartPending"));
      return;
    }
    this.state.restartPending = true;
    this.state.restartChat = String(chat);
    this.save();
    try {
      const argv = process.argv;
      const logTarget = stdoutTarget();
      const body = `
        const { spawn } = require("node:child_process");
        const logTarget = ${JSON.stringify(logTarget)};
        const pid = ${process.pid};
        const argv = ${JSON.stringify(argv)};
        const wait = () => {
          try { process.kill(pid, 0); } catch { relaunch(); return; }
          setTimeout(wait, 200);
        };
        const relaunch = () => {
          const out = logTarget ? require("node:fs").openSync(logTarget, "a") : 1;
          const child = spawn(argv[0], argv.slice(1), {
            detached: true,
            stdio: out ? ["ignore", out, out] : "ignore",
            cwd: process.cwd(),
            env: process.env,
          });
          child.unref();
        };
        wait();
      `;
      const child = spawn(process.execPath, ["-e", body], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();
      this.log("watchdog spawned, will relaunch:", argv.join(" "));
      try { await this.send(chat, this.t(chat, "restarting")); } catch {}
      setTimeout(() => {
        try { process.exit(0); } catch {}
      }, 500);
    } catch (e) {
      this.log("restart spawn failed:", e.message);
      this.state.restartPending = false;
      this.save();
      await this.send(chat, this.t(chat, "restartFailed", { err: e.message }));
    }
  }

  // ---------- access management (admin TG commands) ----------

  async persistAccess(chat, nextAllowedUsers, nextAdminChatIds) {
    const settings = this.svc("settings");
    if (!settings) {
      this.log("persistAccess: settings service not available");
      await this.send(chat, this.t(chat, "persistUnready"));
      return false;
    }
    try {
      await settings.update(SETTINGS_NS, { allowedUsers: nextAllowedUsers, adminChatIds: nextAdminChatIds });
      return true;
    } catch (e) {
      this.log("persistAccess: settings.update failed:", e.message);
      await this.send(chat, this.t(chat, "persistFailed", { err: e.message }));
      return false;
    }
  }

  async chatDisplayName(id) {
    try {
      const info = await this.tg.call("getChat", { chat_id: id });
      if (info.type === "private") return info.username ? `@${info.username}` : (info.first_name ?? null);
      return info.title ?? null;
    } catch { return null; }
  }

  async handleUsersCommand(chat) {
    if (!this.isAdmin(chat)) { await this.send(chat, this.t(chat, "adminOnly", { cmd: "/users" })); return; }
    const map = new Map();
    for (const u of this.config.allowedUsers ?? []) map.set(String(u.chatId), { label: u.label, admin: false });
    if (this.config.allowedChat) {
      const id = String(this.config.allowedChat);
      if (!map.has(id)) map.set(id, { label: undefined, admin: false });
    }
    for (const id of this.adminChats) {
      const e = map.get(id) ?? { label: undefined, admin: true };
      e.admin = true;
      map.set(id, e);
    }
    const rows = await Promise.all([...map.entries()].map(async ([id, e]) => {
      const displayName = (await this.chatDisplayName(id)) ?? e.label ?? id;
      return `${e.admin ? "🛡" : "👤"} ${id}  ${displayName}`;
    }));
    await this.send(chat, this.t(chat, "usersHeader", { n: rows.length, list: rows.join("\n") || this.t(chat, "usersEmpty") }));
  }

  async handleGrantCommand(chat, arg) {
    if (!this.isAdmin(chat)) { await this.send(chat, this.t(chat, "adminOnly", { cmd: "/grant" })); return; }
    let target = String(arg ?? "").trim();
    if (!target) {
      if (String(chat).startsWith("-")) target = chat;
      else { await this.send(chat, this.t(chat, "grantUsage")); return; }
    }
    if (!/^-?\d+$/.test(target)) { await this.send(chat, this.t(chat, "grantBadId", { target })); return; }
    const id = target;
    let label;
    if (String(id).startsWith("-")) {
      try { const info = await this.tg.call("getChat", { chat_id: id }); label = info.title ?? undefined; } catch {}
    }
    const users = [...(this.config.allowedUsers ?? [])];
    if (users.some((u) => String(u.chatId) === id)) {
      await this.send(chat, this.t(chat, "grantAlready", { id }));
      return;
    }
    users.push(label ? { chatId: id, label } : { chatId: id });
    if (!await this.persistAccess(chat, users, [...this.adminChats])) return;
    this.applyAccessConfig({ ...this.config, allowedUsers: users });
    await this.send(chat, this.t(chat, "grantOk", { id, label: label ? this.t(chat, "grantOkLabel", { label }) : "" }));
  }

  async handleRevokeCommand(chat, arg) {
    if (!this.isAdmin(chat)) { await this.send(chat, this.t(chat, "adminOnly", { cmd: "/revoke" })); return; }
    const target = String(arg ?? "").trim();
    if (!/^-?\d+$/.test(target)) { await this.send(chat, this.t(chat, "revokeUsage")); return; }
    const id = String(target);
    if (id === String(chat)) { await this.send(chat, this.t(chat, "revokeSelf")); return; }
    const old = this.config.allowedUsers ?? [];
    if (!old.some((u) => String(u.chatId) === id)) { await this.send(chat, this.t(chat, "revokeNotIn", { id })); return; }
    if (this.isAdmin(id) && this.adminChats.size <= 1) { await this.send(chat, this.t(chat, "revokeLastAdmin")); return; }
    const users = old.filter((u) => String(u.chatId) !== id);
    const admins = [...this.adminChats].filter((a) => a !== id);
    if (!await this.persistAccess(chat, users, admins)) return;
    this.applyAccessConfig({ ...this.config, allowedUsers: users, adminChatIds: admins });
    await this.send(chat, this.t(chat, "revokeOk", { id }));
  }

  async handleAdminCommand(chat, arg) {
    if (!this.isAdmin(chat)) { await this.send(chat, this.t(chat, "adminOnly", { cmd: "/admin" })); return; }
    const m = String(arg ?? "").trim().match(/^(off\s+)?(-?\d+)(?:\s+.*)?$/);
    if (!m) { await this.send(chat, this.t(chat, "adminUsage")); return; }
    const off = !!m[1];
    const id = m[2];
    if (off && id === String(chat)) { await this.send(chat, this.t(chat, "adminSelf")); return; }
    const admins = new Set([...this.adminChats]);
    const users = [...(this.config.allowedUsers ?? [])];
    if (off) {
      if (!admins.has(id)) { await this.send(chat, this.t(chat, "adminNotAdmin", { id })); return; }
      if (admins.size <= 1) { await this.send(chat, this.t(chat, "adminLastAdmin")); return; }
      admins.delete(id);
    } else {
      if (admins.has(id)) { await this.send(chat, this.t(chat, "adminAlready", { id })); return; }
      admins.add(id);
      if (!users.some((u) => String(u.chatId) === id)) users.push({ chatId: id });
    }
    if (!await this.persistAccess(chat, users, [...admins])) return;
    this.applyAccessConfig({ ...this.config, allowedUsers: users, adminChatIds: [...admins] });
    await this.send(chat, off ? this.t(chat, "adminOffOk", { id }) : this.t(chat, "adminOk", { id }));
  }

  // ---------- incoming message flow ----------

  async handleMessage(chat, text, quoted, fromId) {
    const sid = await this.ensureSession(chat);
    await this.send(chat, this.t(chat, "working"));
    this.startTyping(chat);
    const r = this.runtime(chat);
    if (fromId !== undefined && (this.pendingReplies.get(sid) ?? 0) <= 0) r.askerId = fromId;
    this.pendingReplies.set(sid, (this.pendingReplies.get(sid) ?? 0) + 1);
    this.save();
    const waitSeq = r.lastTurnEndSeq;
    const promptText = quoted ? `[Quoted]\n${quoted}\n\n[Message]\n${text}` : text;
    try {
      await this.promptSession(sid, promptText);
    } catch (e) {
      const c = (this.pendingReplies.get(sid) ?? 1) - 1;
      if (c <= 0) this.pendingReplies.delete(sid);
      else this.pendingReplies.set(sid, c);
      this.save();
      this.stopTyping(chat);
      throw e;
    }
    setTimeout(() => {
      if (this.stopped) return;
      if (r.lastTurnEndSeq <= waitSeq) {
        this.log("turn timeout, notifying");
        this.stopTyping(chat);
        this.send(chat, this.t(chat, "turnTimeout")).catch(() => {});
      }
    }, this.config.turnTimeoutMs);
  }

  // ---------- button callbacks ----------

  entryForChat(entry, chat) {
    return entry.chatId === undefined || String(entry.chatId) === String(chat);
  }

  denyAsker(entry, chat, clickerId) {
    if (this.config.askerRequired === false) return false;
    if (clickerId === undefined || clickerId === null) return true;
    if (entry.askerId === undefined || entry.askerId === null) return String(chat).startsWith("-");
    return String(entry.askerId) !== String(clickerId);
  }

  async handleCallback(cq) {
    const data = cq.data ?? "";
    const tgMsgId = cq.message?.message_id;
    const chat = String(cq.message?.chat?.id ?? "");
    const clickerId = cq.from?.id;

    if (chat && !this.isAllowed(chat)) {
      this.log("callback ignored from unauthorized chat:", chat);
      try { await this.tg.call("answerCallbackQuery", { callback_query_id: cq.id, text: this.t(chat, "deniedChat") }); } catch {}
      return;
    }

    let responded = false;
    let denied = false;
    let alertText = null;
    let replyText = null;

    if (data.startsWith("app:")) {
      // Format: app:<key>:allow|reject
      const parts = data.split(":");
      const key = parts[1];
      const action = parts[2];
      const app = this.pendingApprovals.get(key);
      if (!app || !this.entryForChat(app, chat)) {
        alertText = this.t(chat, "expiredAction");
      } else if (this.denyAsker(app, chat, clickerId)) {
        this.log("approval button denied:", clickerId, "chat", chat, "asker", app.askerId);
        denied = true;
        alertText = this.t(chat, "deniedApproval");
      } else {
        const outcome = action === "allow" ? "allowed-once" : "rejected";
        app.resolve(outcome);
        this.log("approval answered:", outcome);
        replyText = action === "allow" ? this.t(chat, "allowOnce") : this.t(chat, "reject");
        responded = true;
      }
    } else if (data.startsWith("q:")) {
      // Format: q:<key>:<optIdx>
      const parts = data.split(":");
      const key = parts[1];
      const idx = parseInt(parts[2], 10);
      const pq = this.pendingQuestions.get(key);
      if (!pq || !this.entryForChat(pq, chat)) {
        alertText = this.t(chat, "expiredAction");
      } else if (this.denyAsker(pq, chat, clickerId)) {
        this.log("question button denied:", clickerId, "chat", chat, "asker", pq.askerId);
        denied = true;
        alertText = this.t(chat, "deniedQuestion");
      } else {
        const opt = pq.question.options?.[idx];
        pq.resolve({ id: pq.question.id, selected: opt ? [opt.label] : [] });
        this.log("question answered:", opt?.label);
        replyText = `${this.t(chat, "submitted")}${opt?.label ? `: ${opt.label}` : ""}`;
        responded = true;
      }
    } else if (data.startsWith("eff:")) {
      const effName = data.slice(4);
      const sid = this.chatEntry(chat).current ?? (chat ? await this.ensureSession(chat) : null);
      if (sid) {
        try {
          const current = await this.getSessionCurrentModel(sid);
          if (current) {
            const res = await this.selectSessionModel(sid, {
              provider: current.provider,
              model: current.model,
              reasoningEffort: effName,
            });
            this.log("effort switched to:", effName);
            replyText = this.t(chat, "effortReply", { name: res?.selected?.reasoningEffort ?? effName });
            responded = true;
          }
        } catch (e) {
          this.log("effort switch err:", e.message);
          replyText = `❌ ${e.message}`;
          responded = true;
        }
      }
    } else if (data.startsWith("perm:")) {
      const presetName = data.slice(5);
      const pp = this.svc("permissionPresets");
      const names = pp ? [...pp.names] : [];
      if (pp && names.includes(presetName)) {
        const sid = this.chatEntry(chat).current ?? (chat ? await this.ensureSession(chat) : null);
        const session = sid ? await this.resolveLiveSession(sid) : null;
        if (session) {
          try {
            pp.set(session, presetName);
            this.log("permission switched to:", presetName);
            replyText = this.t(chat, "permReply", { name: presetName });
            responded = true;
          } catch (e) {
            this.log("permission switch err:", e.message);
            replyText = `❌ ${e.message}`;
            responded = true;
          }
        }
      }
    } else if (data.startsWith("effopt:")) {
      const rest = data.slice(7);
      const sep = rest.indexOf(":");
      const key = sep === -1 ? rest : rest.slice(0, sep);
      const eff = sep === -1 ? "" : rest.slice(sep + 1);
      const choice = this.pendingEffortChoice.get(key);
      if (!choice) {
        this.log("effort choice not found / expired:", key);
        alertText = this.t(chat, "choiceExpired");
      } else if (choice.clickerId !== undefined && clickerId !== choice.clickerId) {
        this.log("effort choice denied for non-initiator:", clickerId, "expected", choice.clickerId);
        denied = true;
        alertText = this.t(chat, "deniedQuestion");
      } else {
        this.pendingEffortChoice.delete(key);
        replyText = await this.performModelSwitch(chat, choice.sessionId, {
          provider: choice.provider, model: choice.model, name: choice.name,
        }, eff || undefined);
        responded = true;
      }
    } else if (data.startsWith("newmode:")) {
      const presetId = data.slice(8);
      const presets = await this.listAgentPresets().catch(() => []);
      const preset = presets.find((p) => p.id === presetId);
      try {
        const sid = await this.createSessionWithPreset(chat, presetId);
        this.log("session created with preset:", presetId, sid);
        replyText = this.t(chat, "useNewCreated", { mode: this.presetLabel(chat, preset ?? { id: presetId }), sid });
        responded = true;
      } catch (e) {
        this.log("create session err:", e.message);
        replyText = `❌ ${e.message}`;
        responded = true;
      }
    }

    try {
      await this.tg.call("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: alertText ?? "",
        show_alert: !!alertText,
      });
    } catch {}

    const replyChat = chat || (this.chats.values().next().value ?? "");
    if (responded && !denied && replyChat && tgMsgId) {
      try {
        await this.tg.call("editMessageText", {
          chat_id: replyChat,
          message_id: tgMsgId,
          text: replyText ?? this.t(replyChat, "submitted"),
        });
      } catch {}
    }
  }

  // ---------- update queue: polling never blocks on processing ----------

  enqueueUpdate(u) {
    this.updateQueue.push(u);
    this.drainQueue();
  }

  async drainQueue() {
    if (this.queueBusy) return;
    this.queueBusy = true;
    try {
      while (this.updateQueue.length) {
        const u = this.updateQueue.shift();
        try { await this.processUpdate(u); } catch (e) { this.log("update err:", e?.message ?? e); }
      }
    } finally {
      this.queueBusy = false;
    }
  }

  async processUpdate(u) {
    this.state.offset = u.update_id + 1;
    this.save();
    if (u.callback_query) { await this.handleCallback(u.callback_query); return; }
    const msg = u.message;
    if (!msg) return;
    const chat = String(msg.chat.id);
    if (!this.isAllowed(chat)) {
      const isPrivateStart = msg.text?.trim() === "/start" && msg.from && !msg.from.is_bot && !String(chat).startsWith("-");
      if (isPrivateStart) {
        if (msg.from?.language_code) this.runtime(chat).language = msg.from.language_code;
        const admins = [...this.adminChats];
        const hint = admins.length
          ? this.t(chat, "unauthorizedHintAdmin", { admin: admins[0] })
          : this.t(chat, "unauthorizedHintNone");
        try { await this.send(chat, this.t(chat, "unauthorized", { id: chat, hint })); } catch {}
      } else {
        if (msg.from && !msg.from.is_bot) {
          this.log("ignored message from chat", chat, "type", msg.chat?.type, "text", (msg.text ?? "").slice(0, 40));
        }
      }
      return;
    }
    if (!this.shouldHandleMessage(msg)) return;

    const langCode = msg.from?.language_code;
    if (langCode) {
      this.runtime(chat).language = langCode;
      if (this.state.chatLangs[chat] !== langCode) {
        this.state.chatLangs[chat] = langCode;
        this.save();
      }
    } else if (this.runtime(chat).language === undefined && this.state.chatLangs?.[chat] === undefined) {
      this.runtime(chat).language = "zh";
    }

    const text = (msg.text ?? msg.caption ?? "").trim();
    let cmd = text;
    if (this.tg?.myId) {
      const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const mine = esc(this.tg.myId);
      cmd = cmd.replace(new RegExp(`^@${mine}(?:[ \\t]+|$)`, "i"), "");
      if (cmd.startsWith("/")) cmd = cmd.replace(new RegExp(`^(\\S+)@${mine}(?=[ \\t]|$)`, "i"), "$1");
      cmd = cmd.trim();
    }

    // Check if this non-command text answers a pending free-text user question.
    const pendingText = this.pendingTextQuestion.get(chat);
    if (pendingText && cmd && !cmd.startsWith("/")) {
      if (!this.denyAsker(pendingText, chat, msg.from?.id)) {
        this.pendingTextQuestion.delete(chat);
        pendingText.resolve(cmd);
        await this.send(chat, this.t(chat, "submitted"));
        return;
      }
    }

    const quoted = quotedTextOf(msg);
    const err = (e) => { try { this.send(chat, this.t(chat, "handleError", { err: e.message })); } catch {} };

    if (String(chat).startsWith("-") && cmd.startsWith("/") && !["/start", "/status", "/help"].includes(cmd)) {
      await this.send(chat, this.t(chat, "groupCmdDenied", { cmd: cmd.split(/\s/)[0] }));
      return;
    }
    if (cmd === "/start") { await this.send(chat, this.t(chat, "startOk")); return; }
    if (cmd === "/status") {
      await this.send(chat, await this.buildStatusText(chat));
      return;
    }
    if (cmd === "/help") {
      await this.sendHelp(chat);
      return;
    }
    if (cmd.startsWith("/sessions")) { try { await this.handleSessionsCommand(chat); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/users")) { try { await this.handleUsersCommand(chat); } catch (e) { err(e); } return; }
    if (/^\/use(?:\s|$)/.test(cmd)) { try { await this.handleUseCommand(chat, cmd.slice(4)); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/models")) { try { await this.handleModelsCommand(chat); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/model")) { try { await this.handleModelCommand(chat, cmd.slice(6), msg.from?.id); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/rename")) { try { await this.handleRenameCommand(chat, cmd.slice(7)); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/effort")) { try { await this.handleEffortCommand(chat); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/grant")) { try { await this.handleGrantCommand(chat, cmd.slice(6)); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/revoke")) { try { await this.handleRevokeCommand(chat, cmd.slice(7)); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/admin")) { try { await this.handleAdminCommand(chat, cmd.slice(6)); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/restart")) { try { await this.handleRestartCommand(chat); } catch (e) { err(e); } return; }
    if (cmd.startsWith("/permission")) { try { await this.handlePermissionCommand(chat, cmd.slice(11)); } catch (e) { err(e); } return; }
    if (!cmd) return;
    try {
      await this.handleMessage(chat, cmd, quoted, msg.from?.id);
    } catch (e) {
      this.log("handle err:", e.message);
      try { await this.send(chat, this.t(chat, "handleError", { err: e.message })); } catch {}
    }
  }

  async sendHelp(chat) {
    const l = this.lang(chat);
    const isGroup = String(chat).startsWith("-");
    if (isGroup) {
      if (l === "ko") {
        await this.send(chat, [
          "📖 그룹 명령어:",
          "메시지를 보내거나 @멘션하면 에이전트가 응답합니다.",
          "/start — 온라인 상태 확인",
          "/status — 상태, 토큰, 컨텍스트",
          "/help — 명령어 목록",
          "그 외 명령어는 1:1 채팅에서 사용해 주세요.",
        ].join("\n"));
      } else if (l === "en") {
        await this.send(chat, [
          "📖 Group commands:",
          "Send a message or @mention me — the agent answers.",
          "/start — check status",
          "/status — status, tokens, context",
          "/help — this list",
          "Other commands require a private chat.",
        ].join("\n"));
      } else {
        await this.send(chat, [
          "📖 群组可用命令:",
          "直接发消息（或 @我）提问，agent 会回复。",
          "/start — 检查在线",
          "/status — 状态/token/上下文",
          "/help — 本列表",
          "其他命令请在私聊中使用。",
        ].join("\n"));
      }
      return;
    }

    const admin = this.isAdmin(chat);
    if (l === "ko") {
      const lines = [
        "📖 명령어:",
        "/sessions — 세션 목록 보기",
        "/use <번호|ID|제목|new> — 세션 전환 / 새 세션",
        "/models — 모델 목록 보기",
        "/model <번호> — 현재 세션 모델 전환",
        "/rename <새 제목> — 현재 세션 이름 변경",
        "/effort — 추론 강도 변경 (버튼)",
        "/permission — 권한 프리셋 조회 / 변경",
        "/status — 상태, 토큰, 컨텍스트",
      ];
      if (admin) {
        lines.push(
          "/users — 허용 목록",
          "/grant <chatId> — 사용자/그룹 허용",
          "/revoke <chatId> — 권한 제거",
          "/admin [off] <chatId> — 관리자 지정/해제",
          "/restart — DSH web 재시작",
        );
      }
      lines.push("일반 텍스트 — 에이전트에게 전송");
      await this.send(chat, lines.join("\n"));
    } else if (l === "en") {
      const lines = [
        "📖 Commands:",
        "/sessions — list all sessions",
        "/use <num|ID|title|new> — switch / create session",
        "/models — list models",
        "/model <num> — switch current session model",
        "/rename <title> — rename current session",
        "/effort — adjust reasoning effort (buttons)",
        "/permission — view / switch permission preset",
        "/status — status, tokens, context",
      ];
      if (admin) {
        lines.push(
          "/users — authorized list",
          "/grant <chatId> — add user/group (in-group /grant grants it)",
          "/revoke <chatId> — remove access",
          "/admin [off] <chatId> — manage admins",
          "/restart — restart DSH web",
        );
      }
      lines.push("Other text — send to the agent");
      await this.send(chat, lines.join("\n"));
    } else {
      const lines = [
        "📖 可用命令:",
        "/sessions — 列出所有会话",
        "/use <编号|ID|标题|new> — 切换/新建会话",
        "/models — 列出模型",
        "/model <编号> — 切换当前会话模型",
        "/rename <新标题> — 重命名当前会话",
        "/effort — 点按钮修改推理强度",
        "/permission — 查看权限并点按钮切换",
        "/status — 在线状态、token、上下文",
      ];
      if (admin) {
        lines.push(
          "/users — 授权列表",
          "/grant <chatId> — 添加用户/群组（群里直接 /grant 授权当前群）",
          "/revoke <chatId> — 移除授权",
          "/admin [off] <chatId> — 设置/取消管理员",
          "/restart — 重启 DSH web",
        );
      }
      lines.push("其他文本 — 发给 agent");
      await this.send(chat, lines.join("\n"));
    }
  }

  // ---------- lifecycle ----------

  start() {
    this.stopped = false;
    this.pollAbort = new AbortController();
    this.log("bridge plugin started");
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);

    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      if (this.stopped) return;
      this.pollLoop();
    }, 1500);

    this.registerCommands();

    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.stopped) return;
      if (this.state.restartPending) {
        this.log("restart marker found, sending auto status");
        const chat = this.state.restartChat ?? [...this.chats][0];
        delete this.state.restartPending;
        delete this.state.restartChat;
        this.save();
        this.buildStatusText(chat)
          .then((text) => this.send(chat, this.t(chat, "restartDone", { body: text })))
          .catch((e) => this.log("auto status failed:", e?.message ?? e));
      }
    }, 8000);
  }

  async registerCommands() {
    const zh = [
      { command: "start", description: "检查在线状态" },
      { command: "sessions", description: "列出所有会话" },
      { command: "use", description: "切换/新建会话" },
      { command: "models", description: "列出模型" },
      { command: "model", description: "切换模型" },
      { command: "rename", description: "重命名当前会话" },
      { command: "effort", description: "点按钮修改推理强度" },
      { command: "permission", description: "查看/切换权限预设" },
      { command: "restart", description: "重启 DSH web" },
      { command: "status", description: "在线状态/token/上下文" },
      { command: "help", description: "命令列表" },
    ];
    const en = [
      { command: "start", description: "Check status" },
      { command: "sessions", description: "List all sessions" },
      { command: "use", description: "Switch / create session" },
      { command: "models", description: "List models" },
      { command: "model", description: "Switch model" },
      { command: "rename", description: "Rename current session" },
      { command: "effort", description: "Adjust reasoning effort" },
      { command: "permission", description: "View / switch permission" },
      { command: "restart", description: "Restart DSH web" },
      { command: "status", description: "Status / tokens / context" },
      { command: "help", description: "Command list" },
    ];
    const ko = [
      { command: "start", description: "온라인 상태 확인" },
      { command: "sessions", description: "세션 목록 보기" },
      { command: "use", description: "세션 전환 / 새 세션" },
      { command: "models", description: "모델 목록 보기" },
      { command: "model", description: "모델 전환" },
      { command: "rename", description: "현재 세션 이름 변경" },
      { command: "effort", description: "추론 강도 변경" },
      { command: "permission", description: "권한 프리셋 조회/변경" },
      { command: "restart", description: "DSH web 재시작" },
      { command: "status", description: "상태 / 토큰 / 컨텍스트" },
      { command: "help", description: "명령어 목록" },
    ];
    try {
      try {
        const me = await this.tg.call("getMe", {});
        this.tg.myId = me.username;
        this.log("bot username:", me.username);
      } catch {}
      await this.tg.call("setMyCommands", { commands: JSON.stringify(zh) });
      await this.tg.call("setMyCommands", { commands: JSON.stringify(en), language_code: "en" });
      await this.tg.call("setMyCommands", { commands: JSON.stringify(ko), language_code: "ko" });
      this.log("command menu registered (zh default + en + ko)");
    } catch (e) {
      this.log("setMyCommands failed:", e.message);
    }
  }

  async pollLoop() {
    while (!this.stopped) {
      try {
        const updates = await this.tg.call("getUpdates", {
          offset: this.state.offset,
          timeout: this.config.pollTimeoutSeconds,
          allowed_updates: JSON.stringify(["message", "edited_message", "callback_query"]),
        }, { signal: this.pollAbort.signal });
        this.log("poll ok, updates:", updates.length);
        for (const u of updates) this.enqueueUpdate(u);
      } catch (e) {
        if (this.stopped) break;
        this.log("poll err:", e.message);
        await sleep(3000);
      }
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = undefined; }
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = undefined; }
    try { this.pollAbort?.abort(); } catch {}
    for (const chat of this.chatState.keys()) this.stopTyping(chat);
    for (const app of this.pendingApprovals.values()) {
      try { app.resolve("unavailable"); } catch {}
    }
    this.pendingApprovals.clear();
    for (const pq of this.pendingQuestions.values()) {
      try { pq.reject(new Error("bridge stopped")); } catch {}
    }
    this.pendingQuestions.clear();
    for (const pt of this.pendingTextQuestion.values()) {
      try { pt.reject(new Error("bridge stopped")); } catch {}
    }
    this.pendingTextQuestion.clear();
    this.log("bridge plugin stopped");
  }
}
