const root = document.querySelector("#app");

const STORAGE_SESSION = "zjh-live-session-id";
const STORAGE_ROOM = "zjh-live-room-code";
const STORAGE_UI = "zjh-live-ui-state";
const storage = window.sessionStorage;
const initialUi = readStoredUiState();

const seatCoordinates = [
  { x: 50, y: 13 },
  { x: 72, y: 18 },
  { x: 85, y: 34 },
  { x: 85, y: 63 },
  { x: 72, y: 82 },
  { x: 50, y: 88 },
  { x: 28, y: 82 },
  { x: 15, y: 63 },
  { x: 15, y: 34 },
  { x: 28, y: 18 },
];

const state = {
  sessionId: getOrCreateSessionId(),
  roomCode: storage.getItem(STORAGE_ROOM) ?? "",
  roomView: null,
  stream: null,
  pollTimer: null,
  reconnectTimer: null,
  reconnectAttempts: 0,
  isRecoveringRoom: false,
  ui: {
    homeMode: initialUi.homeMode,
    panel: initialUi.panel,
    seatModal: initialUi.seatModal,
    peekTargetId: initialUi.peekTargetId,
    error: "",
    info: "",
  },
};

function readStoredUiState() {
  try {
    const raw = storage.getItem(STORAGE_UI);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      homeMode: parsed.homeMode === "join" ? "join" : "create",
      panel: ["invite", "members", "rules", "logs"].includes(parsed.panel) ? parsed.panel : null,
      seatModal:
        Number.isInteger(parsed.seatModal) && parsed.seatModal >= 0 && parsed.seatModal < 10
          ? parsed.seatModal
          : null,
      peekTargetId: typeof parsed.peekTargetId === "string" ? parsed.peekTargetId : null,
    };
  } catch {
    return {
      homeMode: "create",
      panel: null,
      seatModal: null,
      peekTargetId: null,
    };
  }
}

function persistUiState() {
  storage.setItem(
    STORAGE_UI,
    JSON.stringify({
      homeMode: state.ui.homeMode,
      panel: state.ui.panel,
      seatModal: state.ui.seatModal,
      peekTargetId: state.ui.peekTargetId,
    }),
  );
}

function getOrCreateSessionId() {
  const saved = storage.getItem(STORAGE_SESSION);
  if (saved) {
    return saved;
  }

  const next = crypto.randomUUID();
  storage.setItem(STORAGE_SESSION, next);
  localStorage.removeItem(STORAGE_SESSION);
  return next;
}

function formatMoney(amount) {
  return `¥${amount}`;
}

function seatLabel(seatIndex) {
  return `座位 ${seatIndex + 1}`;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function getViewerPlayer() {
  if (!state.roomView?.viewer.playerId) {
    return null;
  }
  return state.roomView.players.find((player) => player.id === state.roomView.viewer.playerId) ?? null;
}

function getSeatPlayer(seatIndex) {
  return state.roomView?.seats?.[seatIndex] ?? null;
}

function getPeekedTargetIds(player) {
  return Array.isArray(player?.peekedTargetIds) ? player.peekedTargetIds : [];
}

function getWaitingPlayers() {
  return state.roomView?.waitingPlayers ?? [];
}

function getCurrentActor() {
  if (!state.roomView?.game.currentActorId) {
    return null;
  }
  return state.roomView.players.find((player) => player.id === state.roomView.game.currentActorId) ?? null;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    headers: {
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
    ...options,
  });

  const payload = await response.json().catch(() => ({ ok: false, error: "服务器返回异常。" }));
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.error ?? "请求失败。");
  }

  return payload;
}

async function createRoom({ roomName, ownerName, bankroll }) {
  const payload = await request("/api/rooms", {
    method: "POST",
    body: JSON.stringify({
      sessionId: state.sessionId,
      roomName,
      ownerName,
      bankroll,
    }),
  });

  await connectToRoom(payload.roomCode, payload.state);
  state.ui.info = "房间已经建好，接下来把房间号和访问地址发给朋友。";
  renderApp();
}

async function joinRoom({ roomCode, playerName, bankroll }) {
  const payload = await request("/api/rooms/join", {
    method: "POST",
    body: JSON.stringify({
      sessionId: state.sessionId,
      roomCode,
      playerName,
      bankroll,
    }),
  });

  await connectToRoom(payload.roomCode, payload.state);
  state.ui.info = "你已经进入房间，等房主安排座位后就能开局。";
  renderApp();
}

async function fetchRoomState(roomCode) {
  const payload = await request(`/api/rooms/${encodeURIComponent(roomCode)}?sessionId=${encodeURIComponent(state.sessionId)}`);
  return payload.state;
}

function closeStream() {
  if (state.stream) {
    state.stream.close();
    state.stream = null;
  }
}

function clearReconnectTimer() {
  if (state.reconnectTimer) {
    window.clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
}

function stopPolling() {
  if (state.pollTimer) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function shouldForgetSavedRoom(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes("房间不存在") || message.includes("你还没有加入这个房间");
}

function shouldReconnectAfterError(error) {
  if (shouldForgetSavedRoom(error)) {
    return false;
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    message.includes("Failed to fetch") ||
    message.includes("NetworkError") ||
    message.includes("服务器返回异常") ||
    message.includes("请求失败")
  );
}

function scheduleRoomReconnect(message = "房间连接短暂中断，正在自动回桌。") {
  if (!state.roomCode || state.reconnectTimer) {
    return;
  }

  state.isRecoveringRoom = true;
  const nextAttempt = state.reconnectAttempts + 1;
  const delay = Math.min(10_000, 1_200 * 2 ** Math.min(nextAttempt - 1, 3));
  state.ui.error = message;
  renderApp();

  state.reconnectTimer = window.setTimeout(async () => {
    state.reconnectTimer = null;
    state.reconnectAttempts = nextAttempt;

    try {
      await connectToRoom(state.roomCode, null, { preserveUi: true });
      state.ui.info = "已自动回到房间，并恢复当前桌面状态。";
      renderApp();
    } catch (error) {
      if (shouldForgetSavedRoom(error)) {
        clearRoom(error instanceof Error ? error.message : "房间已无法恢复。");
        return;
      }

      scheduleRoomReconnect(`房间连接中断，正在进行第 ${nextAttempt + 1} 次重连。`);
    }
  }, delay);
}

function startPolling() {
  stopPolling();
  state.pollTimer = window.setInterval(async () => {
    if (!state.roomCode) {
      return;
    }

    try {
      const latestState = await fetchRoomState(state.roomCode);
      state.roomView = latestState;
      renderApp();
    } catch {
      // SSE is still the primary realtime channel; polling only fills occasional gaps.
    }
  }, 3000);
}

async function connectToRoom(roomCode, nextState = null, options = {}) {
  const preserveUi = options.preserveUi === true;
  closeStream();
  stopPolling();
  clearReconnectTimer();
  state.roomCode = roomCode;
  state.reconnectAttempts = 0;
  state.isRecoveringRoom = false;
  storage.setItem(STORAGE_ROOM, roomCode);
  localStorage.removeItem(STORAGE_ROOM);
  state.roomView = nextState ?? (await fetchRoomState(roomCode));
  if (!preserveUi) {
    state.ui.panel = null;
    state.ui.seatModal = null;
    state.ui.peekTargetId = null;
  }
  renderApp();

  const stream = new EventSource(
    `/api/rooms/${encodeURIComponent(roomCode)}/events?sessionId=${encodeURIComponent(state.sessionId)}`,
  );

  stream.addEventListener("state", (event) => {
    state.roomView = JSON.parse(event.data);
    renderApp();
  });

  stream.addEventListener("room_closed", (event) => {
    const payload = JSON.parse(event.data);
    clearRoom(payload.reason ?? "房间已关闭。");
  });

  stream.onerror = () => {
    scheduleRoomReconnect("实时连接短暂中断，正在恢复房间同步。");
  };

  stream.onopen = () => {
    clearReconnectTimer();
    state.reconnectAttempts = 0;
    state.isRecoveringRoom = false;
    state.ui.error = "";
    renderApp();
  };

  state.stream = stream;
  startPolling();
}

function clearRoom(message = "") {
  closeStream();
  stopPolling();
  clearReconnectTimer();
  state.roomCode = "";
  state.roomView = null;
  state.reconnectAttempts = 0;
  state.isRecoveringRoom = false;
  state.ui.panel = null;
  state.ui.seatModal = null;
  state.ui.peekTargetId = null;
  storage.removeItem(STORAGE_ROOM);
  localStorage.removeItem(STORAGE_ROOM);
  state.ui.info = message;
  renderApp();
}

async function sendAction(action, extra = {}) {
  if (!state.roomCode) {
    return;
  }

  try {
    state.ui.error = "";
    const payload = await request(`/api/rooms/${encodeURIComponent(state.roomCode)}/actions`, {
      method: "POST",
      body: JSON.stringify({
        sessionId: state.sessionId,
        action,
        ...extra,
      }),
    });

    if (payload.closed) {
      clearRoom("房间已关闭。");
      return;
    }

    if (payload.state) {
      state.roomView = payload.state;
    }
    renderApp();
  } catch (error) {
    if (shouldForgetSavedRoom(error)) {
      clearRoom(error instanceof Error ? error.message : "房间已无法恢复。");
      return;
    }

    state.ui.error = error instanceof Error ? error.message : "操作失败。";
    if (shouldReconnectAfterError(error) && state.roomCode) {
      scheduleRoomReconnect("请求没有成功送达，正在检查房间连接。");
    }
    renderApp();
  }
}

function renderCardBack(compact = false) {
  return `<div class="card-back ${compact ? "compact-card" : ""}"><span></span></div>`;
}

function renderCardFace(card, compact = false) {
  const colorClass = card.color === "red" ? "is-red" : "is-black";
  return `
    <div class="playing-card ${compact ? "compact-card" : ""} ${colorClass}">
      <div class="corner top">
        <span>${card.rankLabel}</span>
        <span>${card.suitSymbol}</span>
      </div>
      <div class="center-symbol">${card.suitSymbol}</div>
      <div class="corner bottom">
        <span>${card.suitSymbol}</span>
        <span>${card.rankLabel}</span>
      </div>
    </div>
  `;
}

function renderSeatCards(player) {
  if (!player.cards.length) {
    return `
      <div class="seat-cards">
        <div class="seat-empty-markers">
          <span></span>
          <span></span>
          <span></span>
        </div>
      </div>
    `;
  }

  return `
    <div class="seat-cards">
      ${player.cards
        .map(
          (card) => `
            <div class="seat-card-slot">
              ${card ? renderCardFace(card, true) : renderCardBack(true)}
            </div>
          `,
        )
        .join("")}
    </div>
    ${player.revealNote ? `<div class="seat-reveal-note">${escapeHtml(player.revealNote)}</div>` : ""}
  `;
}

function renderRecoveryCard() {
  if (!state.roomCode || state.roomView) {
    return "";
  }

  return `
    <article class="surface inset-card" style="margin-bottom:18px;">
      <p class="eyebrow">Recovery</p>
      <h2>正在尝试回到你的房间</h2>
      <p class="section-text">
        已记住房间号 ${escapeHtml(state.roomCode)} 和当前设备会话。就算刚才网络抖动、刷新页面或服务短暂重启，也会继续自动重连并恢复到同一张桌子。
      </p>
      <div class="button-row button-row-wrap" style="margin-top:14px;">
        <button class="primary-btn" type="button" data-action="retry-room-recovery">立即重试</button>
        <button class="ghost-btn" type="button" data-action="forget-saved-room">放弃恢复</button>
      </div>
    </article>
  `;
}

function renderHomeView() {
  return `
    <div class="page-shell">
      <header class="surface hero">
        <div>
          <p class="eyebrow">Live Multiplayer</p>
          <h1>真正可多设备联机的炸金花房间</h1>
          <p class="hero-text">
            这版不是本地假联机，而是服务端统一保存房间和牌局状态。房主建好房后，把访问地址和房间号发给朋友，大家在不同手机或电脑上都会进入同一张桌子。
          </p>
        </div>
        <div class="hero-badge">
          <span>当前访问地址</span>
          <strong>${escapeHtml(window.location.origin)}</strong>
          <small>把这个地址和房间号一起发给朋友</small>
        </div>
      </header>

      <section class="surface home-card">
        <div class="home-top">
          <div>
            <p class="eyebrow">Room Entry</p>
            <h2>先选入口，再创建或加入房间</h2>
            <p class="section-text">创建房间的同时会把你自己加入到房间里；加入房间则直接进入成员列表，等待房主安排座位。</p>
          </div>
          <div class="pill-switch">
            <button class="pill-btn ${state.ui.homeMode === "join" ? "is-active" : ""}" type="button" data-action="switch-home-mode" data-mode="join">
              加入房间
            </button>
            <button class="pill-btn ${state.ui.homeMode === "create" ? "is-active" : ""}" type="button" data-action="switch-home-mode" data-mode="create">
              创建房间
            </button>
          </div>
        </div>

        ${renderRecoveryCard()}

        <div class="home-grid">
          <article class="surface inset-card">
            ${
              state.ui.homeMode === "create"
                ? `
                  <p class="eyebrow">Create</p>
                  <h2>创建联机房间</h2>
                  <p class="section-text">房主创建后会自动进入房间，并成为房主玩家。之后只要把访问地址和房间号发给朋友即可。</p>
                  <form id="createRoomForm" class="stack-form">
                    <label class="field">
                      <span>房间名称</span>
                      <input name="roomName" type="text" maxlength="24" placeholder="例如：金钻俱乐部" required />
                    </label>
                    <label class="field">
                      <span>你的名字</span>
                      <input name="ownerName" type="text" maxlength="20" placeholder="例如：房主阿杰" required />
                    </label>
                    <label class="field">
                      <span>初始本金</span>
                      <input name="bankroll" type="number" min="20" step="10" value="500" required />
                    </label>
                    <button class="primary-btn full-width" type="submit">创建房间并进入</button>
                  </form>
                `
                : `
                  <p class="eyebrow">Join</p>
                  <h2>加入朋友的房间</h2>
                  <p class="section-text">朋友先把访问地址和房间号发给你。你打开同一个地址，填入房间号、昵称和本金后就能直接进入。</p>
                  <form id="joinRoomForm" class="stack-form">
                    <label class="field">
                      <span>房间号</span>
                      <input name="roomCode" type="text" maxlength="6" placeholder="例如：A1B2C3" required />
                    </label>
                    <label class="field">
                      <span>你的名字</span>
                      <input name="playerName" type="text" maxlength="20" placeholder="例如：ding" required />
                    </label>
                    <label class="field">
                      <span>初始本金</span>
                      <input name="bankroll" type="number" min="20" step="10" value="500" required />
                    </label>
                    <button class="primary-btn full-width" type="submit">直接加入房间</button>
                  </form>
                `
            }
            ${renderStatusLine()}
          </article>

          <article class="surface inset-card">
            <p class="eyebrow">Flow</p>
            <h2>真实联机版的使用顺序</h2>
            <div class="help-list">
              <article class="help-item">
                <span class="help-index">1</span>
                <div>
                  <strong>房主启动服务并建房</strong>
                  <p>这版需要先运行 npm start，再把局域网访问地址和房间号发给朋友。</p>
                </div>
              </article>
              <article class="help-item">
                <span class="help-index">2</span>
                <div>
                  <strong>朋友从各自设备打开同一地址</strong>
                  <p>每个人都从自己的手机或电脑加入同一房间，看到的是同一份实时房间状态。</p>
                </div>
              </article>
              <article class="help-item">
                <span class="help-index">3</span>
                <div>
                  <strong>房主安排入座并开始发牌</strong>
                  <p>发牌、行动顺序和底池都由服务端统一判定，不会再出现每个设备各玩各的。</p>
                </div>
              </article>
            </div>
            <article class="invite-card">
              <span>联机提醒</span>
              <strong>朋友必须访问同一个服务地址，而不是各自打开本地文件。</strong>
            </article>
          </article>
        </div>
      </section>
    </div>
  `;
}

function renderStatusLine() {
  const message = state.ui.error || state.ui.info;
  if (!message) {
    return "";
  }

  return `
    <p class="status-line ${state.ui.error ? "muted-note" : "muted-note"}">${escapeHtml(message)}</p>
  `;
}

function renderChipEditorButtons(player) {
  if (!state.roomView?.viewer.isOwner || state.roomView.game.phase === "inHand") {
    return "";
  }

  return `
    <div class="button-row button-row-wrap member-actions">
      <button class="ghost-btn" type="button" data-action="chip-add" data-player-id="${player.id}">加钱</button>
      <button class="ghost-btn" type="button" data-action="chip-remove" data-player-id="${player.id}">减钱</button>
      <button class="primary-btn" type="button" data-action="chip-set" data-player-id="${player.id}">
        ${player.bankroll <= 0 ? "重新入场" : "重设筹码"}
      </button>
    </div>
  `;
}

function renderShowdownVoteBox(me) {
  const roomView = state.roomView;
  if (!roomView || roomView.game.phase !== "inHand" || !me || !me.activeInHand || me.folded) {
    return "";
  }

  const voterNames = roomView.game.showdownVoterNames ?? [];
  const voteSummary = roomView.game.showdownEligibleCount
    ? `${roomView.game.showdownVoteCount}/${roomView.game.showdownEligibleCount}`
    : "0/0";

  return `
    <div class="action-note vote-panel">
      <strong>提前开牌比大小</strong>
      <p>
        当前已有 ${voteSummary} 位在场玩家同意提前开牌${voterNames.length ? `：${escapeHtml(voterNames.join("、"))}` : "。"}
      </p>
      <div class="button-row button-row-wrap" style="margin-top:10px;">
        <button class="${roomView.game.showdownRequestedByViewer ? "ghost-btn" : "primary-btn"}" type="button" data-action="toggle-showdown-vote">
          ${roomView.game.showdownRequestedByViewer ? "取消同意开牌" : "同意开牌比大小"}
        </button>
      </div>
    </div>
  `;
}

function renderCommandArea() {
  const roomView = state.roomView;
  const me = getViewerPlayer();
  const currentActor = getCurrentActor();

  if (!roomView) {
    return "";
  }

  if (roomView.game.phase === "lobby") {
    return `
      <div class="command-header">
        <div>
          <p class="eyebrow">Main Control</p>
          <h2>${roomView.viewer.isOwner ? "先邀请朋友、再落座、后开局" : "等待房主安排座位并开始"}</h2>
          <p class="section-text">
            ${roomView.viewer.isOwner ? "朋友加入后会自动进入成员列表，你只需要点击空座安排入桌。" : "你已经在房间里了，等房主安排你入座后，就能跟大家一起开局。"}
          </p>
        </div>
        <div class="button-row button-row-wrap">
          ${
            roomView.viewer.isOwner
              ? `
                <button class="primary-btn" type="button" data-action="start-hand" ${roomView.canStart ? "" : "disabled"}>开始本局</button>
                <button class="ghost-btn" type="button" data-action="open-panel" data-panel="invite">邀请朋友</button>
              `
              : `
                <button class="ghost-btn" type="button" data-action="open-panel" data-panel="invite">查看房间信息</button>
              `
          }
        </div>
      </div>
    `;
  }

  if (roomView.game.phase === "finished") {
    return `
      <div class="command-header">
        <div>
          <p class="eyebrow">Round Result</p>
          <h2>${escapeHtml(roomView.game.resultMessage)}</h2>
          <p class="section-text">摊牌已经完成。房主可以直接再开一局，大家仍然留在同一个联机房间里。</p>
        </div>
        ${
          roomView.viewer.isOwner
            ? `
              <div class="button-row">
                <button class="primary-btn" type="button" data-action="start-hand" ${roomView.canStart ? "" : "disabled"}>再开一局</button>
              </div>
            `
            : ""
        }
      </div>
    `;
  }

  if (!me || me.seatIndex === null) {
    return `
      <div class="command-header">
        <div>
          <p class="eyebrow">Waiting</p>
          <h2>你已经在房间里，等待房主安排座位</h2>
          <p class="section-text">联机状态已经同步成功。等房主把你安排进桌后，你的设备会自动进入可操作状态。</p>
        </div>
      </div>
    `;
  }

  if (!currentActor || currentActor.id !== me.id) {
    return `
      <div class="command-header">
        <div>
          <p class="eyebrow">Action Desk</p>
          <h2>${currentActor ? `现在轮到 ${escapeHtml(currentActor.name)}` : "正在整理行动顺序"}</h2>
          <p class="section-text">
            ${
              me.isAllIn
                ? "你当前已经全下，仍然在场，等其他玩家结束本轮后会自动开牌结算。"
                : "你的设备会实时同步当前行动玩家和底池，不需要刷新页面。"
            }
          </p>
        </div>
      </div>
      ${renderShowdownVoteBox(me)}
    `;
  }

  const peekCandidates = getPeekCandidates();
  const peekedTargetIds = getPeekedTargetIds(me);
  const activeOpponents = state.roomView.players.filter(
    (player) => player.id !== me.id && player.activeInHand && !player.folded && player.seatIndex !== null,
  );
  const peekDisabled = !peekCandidates.length;
  const seenActions = `
    <div class="button-row button-row-wrap">
      <button class="primary-btn" type="button" data-action="seen-call">看牌后跟注 ${formatMoney(roomView.limits.seenCall)}</button>
      <button class="ghost-btn" type="button" data-action="open-peek" ${peekDisabled ? "disabled" : ""}>
        ${
          !activeOpponents.length
            ? "当前没有可看的对手"
            : !peekCandidates.length
              ? "当前对手你都已经看过"
              : `看别人 2 张后继续 ${formatMoney(roomView.limits.peekFee + roomView.limits.seenCall)}`
        }
      </button>
      <button class="danger-btn" type="button" data-action="fold">弃牌</button>
    </div>
    <p class="action-note">
      ${
        !activeOpponents.length
          ? "当前桌上已经没有其他仍在局中的目标可看，等新的回合或其他人继续行动后再看。"
          : !peekCandidates.length
            ? "你本局已经看过当前仍在局中的所有对手了，不能重复看同一个人。其他人仍会知道是谁看了谁；被看的人在看过自己手牌后，会知道被看了哪两张。"
            : peekedTargetIds.length
              ? `你本局已经看过 ${peekedTargetIds.length} 位对手，但还可以继续看没有看过的新目标。看别人牌会先付 ${formatMoney(
                  roomView.limits.peekFee,
                )} 查看 2 张，再补 ${formatMoney(roomView.limits.seenCall)} 继续留局。`
              : `看别人牌会先付 ${formatMoney(roomView.limits.peekFee)} 查看 2 张，再补 ${formatMoney(
                  roomView.limits.seenCall,
                )} 继续留局。同一位对手每局只能被你查看一次，但你仍可以换看其他人。`
      }
    </p>
  `;

  const blindActions = `
    <div class="button-row button-row-wrap">
      <button class="primary-btn" type="button" data-action="blind-call">暗跟 ${formatMoney(roomView.limits.blindCall)}</button>
      <button class="ghost-btn" type="button" data-action="see-cards">看自己的牌</button>
      <button class="danger-btn" type="button" data-action="fold">弃牌</button>
    </div>
    <p class="action-note">第一步可以继续暗跟 20，或者先看自己的 3 张牌。看完后如果继续，需要跟注 50；如果后面全员同意，也可以提前开牌比大小。</p>
  `;

  return `
    <div class="command-header">
      <div>
        <p class="eyebrow">Action Desk</p>
        <h2>轮到你了，${escapeHtml(me.name)}</h2>
        <p class="section-text">
          第 ${roomView.game.round} 轮 · 当前剩余 ${formatMoney(me.bankroll)} · 状态：${escapeHtml(
            me.isAllIn ? "全下待结算" : me.hasSeen ? "已看牌" : "暗牌",
          )}
        </p>
      </div>
    </div>
    ${me.hasSeen ? seenActions : blindActions}
    ${renderShowdownVoteBox(me)}
  `;
}

function renderTableSeats() {
  return seatCoordinates
    .map((position, seatIndex) => {
      const player = getSeatPlayer(seatIndex);
      const currentActor = getCurrentActor();
      const classes = [
        "seat",
        player ? "is-occupied" : "is-empty",
        player && currentActor?.id === player.id ? "is-current" : "",
        player && player.folded ? "is-folded" : "",
      ]
        .filter(Boolean)
        .join(" ");

      return `
        <button
          class="${classes}"
          type="button"
          style="left:${position.x}%; top:${position.y}%"
          data-action="seat-click"
          data-seat-index="${seatIndex}"
        >
          <span class="seat-index">${seatIndex + 1}</span>
          ${
            player
              ? `
                <div class="seat-name">${escapeHtml(player.name)}</div>
                <div class="seat-bankroll">${formatMoney(player.bankroll)}</div>
                <div class="seat-status">${escapeHtml(player.status)}</div>
                ${player.lastActionText ? `<div class="seat-action">${escapeHtml(player.lastActionText)}</div>` : ""}
                ${renderSeatCards(player)}
              `
              : `
                <div class="seat-empty-text">
                  <span>空座</span>
                  <small>${state.roomView.viewer.isOwner ? "点击安排朋友" : "等待房主安排"}</small>
                </div>
              `
          }
        </button>
      `;
    })
    .join("");
}

function renderRoomView() {
  const roomView = state.roomView;
  const me = getViewerPlayer();

  return `
    <div class="page-shell">
      <header class="surface room-top">
        <div class="room-top-main">
          <div>
            <p class="eyebrow">Realtime Room</p>
            <h1>${escapeHtml(roomView.room.name)}</h1>
            <p class="hero-text">
              房主：${escapeHtml(roomView.room.ownerName)} · 房间号：${escapeHtml(roomView.room.code)} · 访问地址：${escapeHtml(
                window.location.origin,
              )}
            </p>
          </div>
          <div class="button-row button-row-wrap">
            <button class="ghost-btn" type="button" data-action="copy-room-code">复制房间号</button>
            <button class="ghost-btn" type="button" data-action="open-panel" data-panel="invite">邀请朋友</button>
            <button class="ghost-btn" type="button" data-action="open-panel" data-panel="members">成员</button>
            <button class="ghost-btn" type="button" data-action="open-panel" data-panel="rules">规则</button>
            <button class="ghost-btn" type="button" data-action="open-panel" data-panel="logs">记录</button>
            ${
              roomView.viewer.isOwner
                ? `<button class="ghost-btn" type="button" data-action="dissolve-room">解散房间</button>`
                : `<button class="ghost-btn" type="button" data-action="leave-room">退出房间</button>`
            }
          </div>
        </div>

        <div class="metric-grid">
          <div class="metric-card">
            <span>底池</span>
            <strong>${formatMoney(roomView.game.pot)}</strong>
          </div>
          <div class="metric-card">
            <span>轮次</span>
            <strong>第 ${roomView.game.round || 0} 轮</strong>
          </div>
          <div class="metric-card">
            <span>当前行动</span>
            <strong>${roomView.game.currentActorName ? escapeHtml(roomView.game.currentActorName) : "等待开局"}</strong>
          </div>
          <div class="metric-card">
            <span>我的状态</span>
            <strong>${me ? escapeHtml(me.status) : "旁观中"}</strong>
          </div>
        </div>
        ${renderStatusLine()}
      </header>

      <section class="surface command-card">
        ${renderCommandArea()}
      </section>

      <section class="surface table-card">
        <div class="section-head">
          <div>
            <p class="eyebrow">Table</p>
            <h2>多设备实时同步牌桌</h2>
          </div>
          <p class="section-text">发牌、看牌、底池和轮次都由服务端统一判定。你现在看到的桌面，就是所有设备共同参与的同一局。</p>
        </div>

        <div class="table-shell">
          <div class="table-board">
            <div class="table-ring" aria-hidden="true"></div>
            <div class="table-center">
              <p class="eyebrow">Casino Table</p>
              <h2>皇家牌桌</h2>
              <p class="table-banner">${escapeHtml(roomView.game.resultMessage)}</p>
              <div class="chip-stack" aria-hidden="true">
                <span></span>
                <span></span>
                <span></span>
              </div>
              <div class="center-boxes">
                <div class="center-box">
                  <span>房间号</span>
                  <strong>${escapeHtml(roomView.room.code)}</strong>
                </div>
                <div class="center-box">
                  <span>落座人数</span>
                  <strong>${roomView.seats.filter(Boolean).length}/10</strong>
                </div>
              </div>
            </div>
            <div class="table-seats">${renderTableSeats()}</div>
          </div>
        </div>
      </section>

      ${renderDrawer()}
      ${renderSeatModal()}
      ${renderPeekModal()}
    </div>
  `;
}

function renderDrawer() {
  if (!state.ui.panel || !state.roomView) {
    return "";
  }

  let title = "";
  let content = "";

  if (state.ui.panel === "invite") {
    title = "邀请朋友";
    content = `
      <div class="help-list">
        <article class="help-item">
          <span class="help-index">1</span>
          <div>
            <strong>把访问地址发给朋友</strong>
            <p>朋友必须从同一个联机地址进入，才能看到同一份实时房间状态。</p>
          </div>
        </article>
        <article class="invite-card">
          <span>访问地址</span>
          <strong>${escapeHtml(window.location.origin)}</strong>
        </article>
        <article class="invite-card">
          <span>房间号</span>
          <strong>${escapeHtml(state.roomView.room.code)}</strong>
        </article>
        <article class="help-item">
          <span class="help-index">2</span>
          <div>
            <strong>朋友加入后自动同步到房间</strong>
            <p>不需要刷新页面，也不需要审核。对方加入成功后，这边的成员列表和牌桌会实时更新。</p>
          </div>
        </article>
      </div>
    `;
  }

  if (state.ui.panel === "members") {
    title = "房间成员";
    content = state.roomView.players.length
      ? `
          <div class="simple-list">
            ${state.roomView.players
              .map(
                (player) => `
                  <article class="member-card">
                    <div>
                      <strong>${escapeHtml(player.name)}</strong>
                      <p>${player.seatIndex !== null ? `${seatLabel(player.seatIndex)} · ` : ""}${escapeHtml(player.status)} · ${formatMoney(player.bankroll)}${state.roomView.game.phase === "inHand" ? ` · 已投入 ${formatMoney(player.commitment)}` : ""}</p>
                      <p class="muted-note">${escapeHtml(player.lastActionText)}</p>
                    </div>
                    ${renderChipEditorButtons(player)}
                  </article>
                `,
              )
              .join("")}
          </div>
        `
      : `<p class="empty-state">当前还没有人加入房间。</p>`;
  }

  if (state.ui.panel === "rules") {
    const limits = state.roomView.limits;
    title = "联机规则";
    content = `
      <div class="rule-box">
        <ul>
          <li>所有设备连接的是同一个服务端房间，房间号一致就代表同一桌。</li>
          <li>每一局开场时，所有已落座玩家先强制下 ${formatMoney(limits.blindCall)} 进场。</li>
          <li>从第 2 轮开始，玩家可以继续暗跟 ${formatMoney(limits.blindCall)}，或者先看自己的 3 张牌。</li>
          <li>看完自己的牌后，如果还想继续留局，需要跟注 ${formatMoney(limits.seenCall)}。</li>
          <li>看别人牌时，可以选择一位仍在局中的对手，并指定查看其中 2 张牌，先付 ${formatMoney(limits.peekFee)}。同一位对手每局只能被你查看一次，但你仍可以换看别的人。</li>
          <li>看完对方 2 张牌后，如果还要继续留局，再付 ${formatMoney(limits.seenCall)}。全桌都会知道是谁看了谁；被看的人在看过自己牌后会知道被看了哪两张。</li>
          <li>如果玩家没弃牌但筹码用完，会进入全下待结算，不会立即出局。1 对 1 时会直接开牌，多人时等本轮结束后按边池结算。</li>
          <li>在场玩家都可以点“同意开牌比大小”。只要仍在场的人全部同意，就会提前摊牌结算。</li>
          <li>房主可以在非牌局进行中为任何玩家加钱、减钱，或者重新设置补码筹码。</li>
        </ul>
      </div>
    `;
  }

  if (state.ui.panel === "logs") {
    title = "房间记录";
    content = `
      <div class="drawer-log-list">
        ${state.roomView.game.logs
          .map(
            (entry) => `
              <article class="log-item tone-${entry.tone}">
                <p>${escapeHtml(entry.text)}</p>
              </article>
            `,
          )
          .join("")}
      </div>
    `;
  }

  return `
    <div class="drawer-overlay" data-action="close-panel"></div>
    <aside class="surface drawer">
      <div class="section-head">
        <h2>${escapeHtml(title)}</h2>
        <button class="icon-btn" type="button" data-action="close-panel">×</button>
      </div>
      ${content}
    </aside>
  `;
}

function renderSeatModal() {
  if (state.ui.seatModal === null || !state.roomView) {
    return "";
  }

  const seatIndex = state.ui.seatModal;
  const player = getSeatPlayer(seatIndex);
  const waitingPlayers = getWaitingPlayers();

  return `
    <div class="modal-layer">
      <div class="surface modal-card">
        <div class="section-head">
          <div>
            <p class="eyebrow">Seat</p>
            <h2>${seatLabel(seatIndex)}</h2>
          </div>
          <button class="icon-btn" type="button" data-action="close-seat-modal">×</button>
        </div>
        ${
          player
            ? `
              <article class="member-card">
                <div>
                  <strong>${escapeHtml(player.name)}</strong>
                  <p>${formatMoney(player.bankroll)} · ${escapeHtml(player.status)}</p>
                  <p class="muted-note">${escapeHtml(player.lastActionText)}</p>
                </div>
              </article>
              ${
                state.roomView.viewer.isOwner && state.roomView.game.phase !== "inHand"
                  ? `
                    <div class="button-row button-row-wrap" style="margin-top:14px;">
                      <button class="ghost-btn" type="button" data-action="remove-seat" data-seat-index="${seatIndex}">
                        撤下座位
                      </button>
                      <button class="ghost-btn" type="button" data-action="chip-add" data-player-id="${player.id}">加钱</button>
                      <button class="ghost-btn" type="button" data-action="chip-remove" data-player-id="${player.id}">减钱</button>
                      <button class="primary-btn" type="button" data-action="chip-set" data-player-id="${player.id}">
                        ${player.bankroll <= 0 ? "重新入场" : "重设筹码"}
                      </button>
                    </div>
                  `
                  : ""
              }
            `
            : state.roomView.viewer.isOwner
              ? waitingPlayers.length
                ? `
                    <div class="simple-list">
                      ${waitingPlayers
                        .map(
                          (waitingPlayer) => `
                            <article class="member-card">
                              <div>
                                <strong>${escapeHtml(waitingPlayer.name)}</strong>
                                <p>${formatMoney(waitingPlayer.bankroll)} · ${escapeHtml(waitingPlayer.status)}</p>
                              </div>
                              <button
                                class="primary-btn"
                                type="button"
                                data-action="assign-seat"
                                data-player-id="${waitingPlayer.id}"
                                data-seat-index="${seatIndex}"
                              >
                                安排到这里
                              </button>
                            </article>
                          `,
                        )
                        .join("")}
                    </div>
                  `
                : `<p class="empty-state">目前没有等待入座的朋友。</p>`
              : `<p class="empty-state">这个位置还空着，等待房主安排成员入桌。</p>`
        }
      </div>
    </div>
  `;
}

function getPeekCandidates() {
  const me = getViewerPlayer();
  if (!me) {
    return [];
  }
  const peekedTargetIds = getPeekedTargetIds(me);
  return state.roomView.players.filter(
    (player) =>
      player.id !== me.id &&
      player.activeInHand &&
      !player.folded &&
      player.seatIndex !== null &&
      !peekedTargetIds.includes(player.id),
  );
}

function renderPeekModal() {
  if (!state.ui.peekTargetId || !state.roomView) {
    return "";
  }

  const candidates = getPeekCandidates();
  const activeTarget =
    candidates.find((player) => player.id === state.ui.peekTargetId) ?? candidates[0] ?? null;

  if (!activeTarget) {
    return "";
  }

  return `
    <div class="modal-layer">
      <div class="surface modal-card">
        <div class="section-head">
          <div>
            <p class="eyebrow">Peek</p>
            <h2>选择要查看的对手和牌位</h2>
          </div>
          <button class="icon-btn" type="button" data-action="close-peek">×</button>
        </div>
        <p class="section-text">
          先付 ${formatMoney(state.roomView.limits.peekFee)} 查看对方 2 张牌，再补 ${formatMoney(
            state.roomView.limits.seenCall,
          )} 继续留局。你不能在同一局里重复看同一个人，但仍可以换看其他对手。全桌会知道你看了谁，但对方只有在看过自己牌后才知道被看了哪两张。
        </p>
        <div class="peek-layout">
          <div class="simple-list">
            ${candidates
              .map(
                (player) => `
                  <article class="member-card ${activeTarget.id === player.id ? "is-selected" : ""}">
                    <div>
                      <strong>${escapeHtml(player.name)}</strong>
                      <p>${seatLabel(player.seatIndex)} · ${formatMoney(player.bankroll)} · ${escapeHtml(player.status)}</p>
                    </div>
                    <button class="${activeTarget.id === player.id ? "primary-btn" : "ghost-btn"}" type="button" data-action="select-peek-target" data-player-id="${player.id}">
                      ${activeTarget.id === player.id ? "已选中" : "查看这位"}
                    </button>
                  </article>
                `,
              )
              .join("")}
          </div>
          <div class="peek-preview">
            <strong>${escapeHtml(activeTarget.name)}</strong>
            <p>这位玩家有 3 张底牌。你可以决定要看第 1 张、第 2 张或第 3 张中的任意两张。</p>
            <div class="modal-cards">
              <div class="card-slot-tag">${renderCardBack()}<span>第 1 张</span></div>
              <div class="card-slot-tag">${renderCardBack()}<span>第 2 张</span></div>
              <div class="card-slot-tag">${renderCardBack()}<span>第 3 张</span></div>
            </div>
            <div class="peek-option-grid" style="margin-top:14px;">
              ${[
                [0, 1],
                [0, 2],
                [1, 2],
              ]
                .map(
                  (choice) => `
                    <button
                      class="ghost-btn peek-option"
                      type="button"
                      data-action="confirm-peek"
                      data-player-id="${activeTarget.id}"
                      data-pair="${choice.join(",")}"
                    >
                      看第 ${choice[0] + 1} 张 + 第 ${choice[1] + 1} 张
                    </button>
                  `,
                )
                .join("")}
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderApp() {
  persistUiState();
  root.innerHTML = state.roomView ? renderRoomView() : renderHomeView();
}

async function refreshRoomSilently() {
  if (!state.roomCode) {
    return;
  }

  try {
    state.roomView = await fetchRoomState(state.roomCode);
  } catch {
    // Keep current UI when the refresh cannot complete immediately.
  }
}

async function openSeatModal(seatIndex) {
  await refreshRoomSilently();
  state.ui.seatModal = seatIndex;
  renderApp();
}

function closeSeatModal() {
  state.ui.seatModal = null;
  renderApp();
}

function openPanel(panel) {
  state.ui.panel = panel;
  renderApp();
}

function closePanel() {
  state.ui.panel = null;
  renderApp();
}

function openPeekModal() {
  const candidates = getPeekCandidates();
  if (!candidates.length) {
    state.ui.error = "当前没有可以查看的对手。";
    renderApp();
    return;
  }

  state.ui.peekTargetId = candidates[0].id;
  renderApp();
}

function closePeekModal() {
  state.ui.peekTargetId = null;
  renderApp();
}

async function requestChipEdit(playerId, mode) {
  const player = state.roomView?.players.find((entry) => entry.id === playerId);
  if (!player) {
    return;
  }

  const defaultValue = mode === "set" ? String(Math.max(200, player.bankroll || 500)) : "100";
  const label =
    mode === "set"
      ? `${player.name} 的新筹码`
      : mode === "delta"
        ? `输入要给 ${player.name} 增加的筹码`
        : `输入要从 ${player.name} 扣除的筹码`;
  const raw = window.prompt(label, defaultValue);
  if (raw === null) {
    return;
  }

  const amount = Math.floor(Number(raw));
  if (!Number.isFinite(amount) || amount < 0) {
    state.ui.error = "请输入大于等于 0 的整数筹码。";
    renderApp();
    return;
  }

  if (mode === "set") {
    await sendAction("edit_bankroll", { playerId, mode: "set", amount });
    return;
  }

  await sendAction("edit_bankroll", {
    playerId,
    mode: "delta",
    amount: mode === "delta" ? amount : -amount,
  });
}

async function copyRoomCode() {
  if (!state.roomView) {
    return;
  }

  try {
    await navigator.clipboard.writeText(state.roomView.room.code);
    state.ui.info = "房间号已经复制。";
  } catch {
    state.ui.info = `房间号：${state.roomView.room.code}`;
  }
  renderApp();
}

document.addEventListener("click", async (event) => {
  const trigger = event.target.closest("[data-action]");
  if (!trigger) {
    return;
  }

  const action = trigger.dataset.action;

  if (action === "retry-room-recovery") {
    scheduleRoomReconnect("正在手动重试恢复房间。");
    return;
  }

  if (action === "forget-saved-room") {
    clearRoom("已放弃恢复这个房间。");
    return;
  }

  if (action === "switch-home-mode") {
    state.ui.homeMode = trigger.dataset.mode === "join" ? "join" : "create";
    state.ui.error = "";
    state.ui.info = "";
    renderApp();
    return;
  }

  if (action === "open-panel") {
    openPanel(trigger.dataset.panel);
    return;
  }

  if (action === "close-panel") {
    closePanel();
    return;
  }

  if (action === "seat-click") {
    await openSeatModal(Number(trigger.dataset.seatIndex));
    return;
  }

  if (action === "close-seat-modal") {
    closeSeatModal();
    return;
  }

  if (action === "assign-seat") {
    await sendAction("seat_player", {
      playerId: trigger.dataset.playerId,
      seatIndex: Number(trigger.dataset.seatIndex),
    });
    state.ui.seatModal = null;
    renderApp();
    return;
  }

  if (action === "remove-seat") {
    await sendAction("remove_seat", { seatIndex: Number(trigger.dataset.seatIndex) });
    state.ui.seatModal = null;
    renderApp();
    return;
  }

  if (action === "chip-add") {
    await requestChipEdit(String(trigger.dataset.playerId ?? ""), "delta");
    return;
  }

  if (action === "chip-remove") {
    await requestChipEdit(String(trigger.dataset.playerId ?? ""), "subtract");
    return;
  }

  if (action === "chip-set") {
    await requestChipEdit(String(trigger.dataset.playerId ?? ""), "set");
    return;
  }

  if (action === "start-hand") {
    await sendAction("start_hand");
    return;
  }

  if (action === "blind-call") {
    await sendAction("blind_call");
    return;
  }

  if (action === "see-cards") {
    await sendAction("see_cards");
    return;
  }

  if (action === "seen-call") {
    await sendAction("seen_call");
    return;
  }

  if (action === "fold") {
    await sendAction("fold");
    return;
  }

  if (action === "toggle-showdown-vote") {
    await sendAction("toggle_showdown_vote");
    return;
  }

  if (action === "open-peek") {
    openPeekModal();
    return;
  }

  if (action === "close-peek") {
    closePeekModal();
    return;
  }

  if (action === "select-peek-target") {
    state.ui.peekTargetId = trigger.dataset.playerId;
    renderApp();
    return;
  }

  if (action === "confirm-peek") {
    const indices = String(trigger.dataset.pair ?? "")
      .split(",")
      .map((value) => Number(value));
    await sendAction("peek_opponent", {
      targetPlayerId: trigger.dataset.playerId,
      indices,
    });
    state.ui.peekTargetId = null;
    renderApp();
    return;
  }

  if (action === "copy-room-code") {
    await copyRoomCode();
    return;
  }

  if (action === "leave-room") {
    if (window.confirm("确定要退出当前房间吗？")) {
      await sendAction("leave_room");
      clearRoom("你已经退出房间。");
    }
    return;
  }

  if (action === "dissolve-room") {
    if (window.confirm("确定要解散这个联机房间吗？所有设备都会退出。")) {
      await sendAction("dissolve_room");
      clearRoom("房间已解散。");
    }
  }
});

document.addEventListener("submit", async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) {
    return;
  }

  event.preventDefault();
  state.ui.error = "";
  state.ui.info = "";

  try {
    if (form.id === "createRoomForm") {
      const formData = new FormData(form);
      const roomName = String(formData.get("roomName") ?? "").trim();
      const ownerName = String(formData.get("ownerName") ?? "").trim();
      const bankroll = Number(formData.get("bankroll"));
      await createRoom({ roomName, ownerName, bankroll });
      return;
    }

    if (form.id === "joinRoomForm") {
      const formData = new FormData(form);
      const roomCode = String(formData.get("roomCode") ?? "").trim().toUpperCase();
      const playerName = String(formData.get("playerName") ?? "").trim();
      const bankroll = Number(formData.get("bankroll"));
      await joinRoom({ roomCode, playerName, bankroll });
      return;
    }
  } catch (error) {
    state.ui.error = error instanceof Error ? error.message : "提交失败。";
    renderApp();
  }
});

async function bootstrap() {
  renderApp();

  if (!state.roomCode) {
    return;
  }

  try {
    state.isRecoveringRoom = true;
    state.ui.info = "正在恢复你刚才的房间和牌桌状态。";
    renderApp();
    await connectToRoom(state.roomCode, null, { preserveUi: true });
    state.ui.info = "已自动回到刚才的房间。";
    renderApp();
  } catch (error) {
    if (shouldForgetSavedRoom(error)) {
      clearRoom(error instanceof Error ? error.message : "恢复房间失败。");
      return;
    }

    state.roomView = null;
    state.isRecoveringRoom = true;
    state.ui.error = "暂时没连上房间，系统会继续自动重连。";
    renderApp();
    scheduleRoomReconnect("房间暂时不可达，正在自动重连。");
  }
}

window.addEventListener("online", () => {
  if (state.roomCode && (!state.roomView || state.isRecoveringRoom)) {
    scheduleRoomReconnect("网络已恢复，正在自动回到房间。");
  }
});

bootstrap();
