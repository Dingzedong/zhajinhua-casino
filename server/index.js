import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compareHands,
  dealHands,
  evaluateHand,
  getSpecialReward,
  getSpecialRewardLabel,
} from "../shared/engine.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
const ROOMS_DATA_FILE = process.env.ROOMS_DATA_FILE ?? path.join(rootDir, "data", "rooms.json");

const BLIND_CALL = 20;
const SEEN_CALL = 50;
const PEEK_FEE = 50;
const SEAT_COUNT = 10;
const PEEK_CHOICES = new Set(["0,1", "0,2", "1,2"]);
const AVATAR_MIN = 4;
const AVATAR_MAX = 96;
const AVATAR_SPAWNS = [
  { x: 10, y: 22 },
  { x: 26, y: 14 },
  { x: 44, y: 24 },
  { x: 62, y: 15 },
  { x: 80, y: 24 },
  { x: 90, y: 18 },
  { x: 16, y: 72 },
  { x: 34, y: 82 },
  { x: 58, y: 80 },
  { x: 82, y: 72 },
];
const AVATAR_HUES = [18, 44, 82, 132, 188, 224, 272, 318];
const AVATAR_VARIANTS = [
  { kind: "mochi", shape: "round" },
  { kind: "kitty", shape: "round" },
  { kind: "bot", shape: "square" },
  { kind: "sprout", shape: "round" },
  { kind: "bunny", shape: "round" },
  { kind: "bear", shape: "square" },
];

const rooms = new Map();
let persistQueue = Promise.resolve();

function createInitialGameState() {
  return {
    phase: "lobby",
    round: 0,
    pot: 0,
    roundQueue: [],
    resultMessage: "朋友加入后，先安排座位，再开始这一局。",
    logs: [createBootLog()],
    privateViews: {},
    privateNotices: {},
    showdownVotes: {},
    autoStartAt: null,
    handStarterSeatIndex: null,
    roundStarterSeatIndex: null,
  };
}

function createBootLog() {
  return {
    id: "boot",
    tone: "system",
    text: "房间已经准备好，分享房间号给朋友，让大家用不同设备直接加入。",
  };
}

function createRoomSettings() {
  return {
    autoNextHand: true,
    autoNextDelayMs: 4500,
  };
}

function formatMoney(amount) {
  return `¥${amount}`;
}

function seatLabel(seatIndex) {
  return `座位 ${seatIndex + 1}`;
}

function clampAvatarValue(value) {
  return Math.min(AVATAR_MAX, Math.max(AVATAR_MIN, Number(value) || 0));
}

function createAvatarState(index = 0) {
  const spawn = AVATAR_SPAWNS[index % AVATAR_SPAWNS.length];
  const variant = AVATAR_VARIANTS[index % AVATAR_VARIANTS.length];
  return {
    x: spawn.x,
    y: spawn.y,
    hue: AVATAR_HUES[index % AVATAR_HUES.length],
    kind: variant.kind,
    shape: variant.shape,
    facing: index % 2 === 0 ? "right" : "left",
    bubbleText: "",
    bubbleKind: "",
    bubbleUntil: 0,
    effectType: "",
    effectUntil: 0,
  };
}

function hydrateAvatarState(rawAvatar, index = 0) {
  const base = createAvatarState(index);
  return {
    ...base,
    ...(rawAvatar ?? {}),
    x: clampAvatarValue(rawAvatar?.x ?? base.x),
    y: clampAvatarValue(rawAvatar?.y ?? base.y),
    hue: Number.isFinite(Number(rawAvatar?.hue)) ? Number(rawAvatar.hue) : base.hue,
    kind: AVATAR_VARIANTS.some((variant) => variant.kind === rawAvatar?.kind) ? rawAvatar.kind : base.kind,
    shape: ["square", "round"].includes(rawAvatar?.shape) ? rawAvatar.shape : base.shape,
    facing: rawAvatar?.facing === "left" ? "left" : "right",
    bubbleText: typeof rawAvatar?.bubbleText === "string" ? rawAvatar.bubbleText : "",
    bubbleKind: typeof rawAvatar?.bubbleKind === "string" ? rawAvatar.bubbleKind : "",
    bubbleUntil: Number(rawAvatar?.bubbleUntil ?? 0),
    effectType: typeof rawAvatar?.effectType === "string" ? rawAvatar.effectType : "",
    effectUntil: Number(rawAvatar?.effectUntil ?? 0),
  };
}

function addLog(room, text, tone = "info") {
  room.game.logs.unshift({
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    tone,
    text,
  });
  room.game.logs = room.game.logs.slice(0, 100);
  room.updatedAt = Date.now();
}

function createPlayer(sessionId, name, bankroll, avatar) {
  return {
    id: randomUUID(),
    sessionId,
    name,
    bankroll,
    avatar,
    seatIndex: null,
    hand: [],
    activeInHand: false,
    folded: false,
    hasSeen: false,
    isBusted: false,
    isAllIn: false,
    commitment: 0,
    peekedTargetIds: [],
    peekedBy: [],
    lastActionText: "已加入房间，等待落座",
    lastHandLabel: "",
  };
}

function createChatMessage(player, text) {
  return {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    playerId: player.id,
    playerName: player.name,
    text,
    createdAt: Date.now(),
  };
}

function setAvatarBubble(player, text, kind = "chat", duration = 5000) {
  player.avatar.bubbleText = text;
  player.avatar.bubbleKind = kind;
  player.avatar.bubbleUntil = Date.now() + duration;
}

function setAvatarEffect(player, type, duration = 1200) {
  player.avatar.effectType = type;
  player.avatar.effectUntil = Date.now() + duration;
}

function createAvatarView(player) {
  const now = Date.now();
  return {
    x: clampAvatarValue(player.avatar?.x),
    y: clampAvatarValue(player.avatar?.y),
    hue: player.avatar?.hue ?? 44,
    kind: player.avatar?.kind ?? "mochi",
    shape: player.avatar?.shape ?? "round",
    facing: player.avatar?.facing === "left" ? "left" : "right",
    bubbleText: player.avatar?.bubbleUntil > now ? player.avatar.bubbleText : "",
    bubbleKind: player.avatar?.bubbleUntil > now ? player.avatar.bubbleKind : "",
    bubbleUntil: player.avatar?.bubbleUntil > now ? player.avatar.bubbleUntil : 0,
    effectType: player.avatar?.effectUntil > now ? player.avatar.effectType : "",
    effectUntil: player.avatar?.effectUntil > now ? player.avatar.effectUntil : 0,
  };
}

function buildPresenceSnapshot(room) {
  return {
    players: room.players.map((player) => ({
      id: player.id,
      avatar: createAvatarView(player),
    })),
  };
}

function addChatEntry(room, player, text) {
  room.chat.push(createChatMessage(player, text));
  room.chat = room.chat.slice(-80);
  touchRoom(room);
}

function addPrivateNotice(room, sessionId, text) {
  if (!sessionId || !text) {
    return;
  }

  const current = room.game.privateNotices[sessionId];
  room.game.privateNotices[sessionId] = current ? `${current}\n${text}` : text;
}

function touchRoom(room) {
  room.updatedAt = Date.now();
}

function serializeRoom(room) {
  return {
    code: room.code,
    name: room.name,
    ownerSessionId: room.ownerSessionId,
    players: room.players,
    seats: room.seats,
    chat: room.chat,
    settings: room.settings,
    game: room.game,
    createdAt: room.createdAt ?? Date.now(),
    updatedAt: room.updatedAt ?? Date.now(),
  };
}

function hydrateRoom(snapshot) {
  const game = snapshot.game ?? createInitialGameState();
  return {
    code: snapshot.code,
    name: snapshot.name,
    ownerSessionId: snapshot.ownerSessionId,
    players: Array.isArray(snapshot.players)
      ? snapshot.players.map((player, index) => ({
          ...player,
          avatar: hydrateAvatarState(player.avatar, index),
        }))
      : [],
    seats: Array.isArray(snapshot.seats) ? snapshot.seats : Array(SEAT_COUNT).fill(null),
    chat: Array.isArray(snapshot.chat) ? snapshot.chat : [],
    settings: {
      ...createRoomSettings(),
      ...(snapshot.settings ?? {}),
    },
    game: {
      ...createInitialGameState(),
      ...game,
      logs: Array.isArray(game.logs) && game.logs.length ? game.logs : [createBootLog()],
      privateViews: game.privateViews ?? {},
      privateNotices: game.privateNotices ?? {},
      showdownVotes: game.showdownVotes ?? {},
    },
    createdAt: Number(snapshot.createdAt ?? Date.now()),
    updatedAt: Number(snapshot.updatedAt ?? Date.now()),
    streams: new Set(),
    nextHandTimer: null,
  };
}

async function writeRoomsSnapshot() {
  const directory = path.dirname(ROOMS_DATA_FILE);
  await mkdir(directory, { recursive: true });

  const payload = {
    version: 1,
    savedAt: Date.now(),
    rooms: [...rooms.values()].map(serializeRoom),
  };

  const tempFile = `${ROOMS_DATA_FILE}.tmp`;
  await writeFile(tempFile, JSON.stringify(payload, null, 2), "utf8");
  await rename(tempFile, ROOMS_DATA_FILE);
}

function persistRooms() {
  persistQueue = persistQueue
    .catch(() => undefined)
    .then(() => writeRoomsSnapshot());
  return persistQueue;
}

async function loadPersistedRooms() {
  try {
    const raw = await readFile(ROOMS_DATA_FILE, "utf8");
    const payload = JSON.parse(raw);
    const snapshots = Array.isArray(payload?.rooms) ? payload.rooms : [];
    snapshots.forEach((snapshot) => {
      if (!snapshot?.code) {
        return;
      }
      const room = hydrateRoom(snapshot);
      rooms.set(room.code, room);
      restoreAutoNextHand(room);
    });

    if (snapshots.length) {
      console.log(`已恢复 ${snapshots.length} 个持久化房间状态。`);
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return;
    }
    console.error("读取持久化房间失败，将继续使用空房间状态。", error);
  }
}

function generateRoomCode() {
  let code = "";
  do {
    code = Math.random().toString(36).slice(2, 8).toUpperCase();
  } while (rooms.has(code));
  return code;
}

function getPlayer(room, playerId) {
  return room.players.find((player) => player.id === playerId) ?? null;
}

function getPlayerBySession(room, sessionId) {
  return room.players.find((player) => player.sessionId === sessionId) ?? null;
}

function getNearestAvatarTarget(room, actor) {
  const candidates = room.players.filter((player) => player.id !== actor.id);
  if (!candidates.length) {
    return null;
  }

  return candidates
    .map((player) => {
      const dx = (player.avatar?.x ?? 50) - (actor.avatar?.x ?? 50);
      const dy = (player.avatar?.y ?? 50) - (actor.avatar?.y ?? 50);
      return { player, distance: Math.hypot(dx, dy) };
    })
    .sort((left, right) => left.distance - right.distance)[0]?.player ?? null;
}

function getWaitingPlayers(room) {
  return room.players
    .filter((player) => player.seatIndex === null)
    .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

function getSeatedPlayers(room) {
  return room.players
    .filter((player) => player.seatIndex !== null)
    .sort((left, right) => left.seatIndex - right.seatIndex);
}

function sortPlayersClockwise(players, startSeatIndex = null) {
  if (!players.length) {
    return [];
  }
  if (startSeatIndex === null || startSeatIndex === undefined || startSeatIndex < 0) {
    return [...players].sort((left, right) => left.seatIndex - right.seatIndex);
  }

  return [...players].sort((left, right) => {
    const leftDistance = (left.seatIndex - startSeatIndex + SEAT_COUNT) % SEAT_COUNT;
    const rightDistance = (right.seatIndex - startSeatIndex + SEAT_COUNT) % SEAT_COUNT;
    if (leftDistance !== rightDistance) {
      return leftDistance - rightDistance;
    }
    return left.seatIndex - right.seatIndex;
  });
}

function getActivePlayers(room) {
  return getSeatedPlayers(room).filter((player) => player.activeInHand && !player.folded);
}

function getActionablePlayers(room) {
  return getActivePlayers(room).filter((player) => !player.isAllIn);
}

function getNextSeatIndex(players, fromSeatIndex = null) {
  if (!players.length) {
    return null;
  }
  if (fromSeatIndex === null || fromSeatIndex === undefined || fromSeatIndex < 0) {
    return players[0].seatIndex;
  }

  const clockwise = sortPlayersClockwise(players, (fromSeatIndex + 1) % SEAT_COUNT);
  return clockwise[0]?.seatIndex ?? null;
}

function createRoundQueue(room, startSeatIndex) {
  return sortPlayersClockwise(getActionablePlayers(room), startSeatIndex).map((player) => player.id);
}

function getCurrentActor(room) {
  return getPlayer(room, room.game.roundQueue[0]) ?? null;
}

function getRoomReadyToStart(room) {
  const seatedPlayers = getSeatedPlayers(room);
  return seatedPlayers.length >= 2 && seatedPlayers.every((player) => player.bankroll >= BLIND_CALL);
}

function getShowdownEligiblePlayers(room) {
  return getActivePlayers(room);
}

function formatPeekPositions(indices) {
  return indices.map((index) => `第 ${index + 1} 张`).join("、");
}

function getPlayerStatus(room, player) {
  if (room.game.phase === "lobby") {
    if (player.seatIndex === null) {
      return "已加入待入座";
    }
    return player.bankroll > 0 ? "已入座" : "待补码";
  }

  if (room.game.phase === "inHand") {
    if (player.folded) {
      return "弃牌";
    }
    if (player.activeInHand && player.isAllIn) {
      return "全下待结算";
    }
    if (player.activeInHand && player.hasSeen) {
      return "已看牌";
    }
    if (player.activeInHand) {
      return "暗牌中";
    }
  }

  if (player.bankroll <= 0) {
    return "待补码";
  }

  if (room.game.phase === "finished") {
    return "已结算";
  }

  return player.seatIndex === null ? "等待中" : "待开局";
}

function resetShowdownVotes(room) {
  room.game.showdownVotes = {};
}

function clearAutoNextHand(room) {
  if (room.nextHandTimer) {
    clearTimeout(room.nextHandTimer);
    room.nextHandTimer = null;
  }
  room.game.autoStartAt = null;
}

async function triggerAutoNextHand(room) {
  room.nextHandTimer = null;
  room.game.autoStartAt = null;

  if (!rooms.has(room.code) || room.game.phase !== "finished" || !room.settings.autoNextHand || !getRoomReadyToStart(room)) {
    await persistRooms();
    if (rooms.has(room.code)) {
      broadcastRoom(room);
    }
    return;
  }

  prepareHand(room);
  await persistRooms();
  if (rooms.has(room.code)) {
    broadcastRoom(room);
  }
}

function scheduleAutoNextHand(room) {
  clearAutoNextHand(room);
  if (room.game.phase !== "finished" || !room.settings.autoNextHand || !getRoomReadyToStart(room)) {
    return;
  }

  const delay = Math.max(1200, Number(room.settings.autoNextDelayMs ?? 4500));
  room.game.autoStartAt = Date.now() + delay;
  room.nextHandTimer = setTimeout(() => {
    triggerAutoNextHand(room).catch((error) => {
      console.error("自动开局失败。", error);
    });
  }, delay);
}

function restoreAutoNextHand(room) {
  clearAutoNextHand(room);
  if (room.game.phase !== "finished" || !room.settings.autoNextHand || !room.game.autoStartAt || !getRoomReadyToStart(room)) {
    room.game.autoStartAt = null;
    return;
  }

  const delay = Math.max(250, room.game.autoStartAt - Date.now());
  room.nextHandTimer = setTimeout(() => {
    triggerAutoNextHand(room).catch((error) => {
      console.error("恢复自动开局失败。", error);
    });
  }, delay);
}

function resetPerHandState(room) {
  clearAutoNextHand(room);
  room.players.forEach((player) => {
    player.hand = [];
    player.activeInHand = false;
    player.folded = false;
    player.hasSeen = false;
    player.isBusted = player.bankroll <= 0;
    player.isAllIn = false;
    player.commitment = 0;
    player.peekedTargetIds = [];
    player.peekedBy = [];
    player.lastActionText = player.seatIndex !== null ? "等待开局" : player.lastActionText;
    player.lastHandLabel = "";
  });
  room.game.privateViews = {};
  room.game.privateNotices = {};
  resetShowdownVotes(room);
  room.game.roundStarterSeatIndex = null;
}

function setPlayerAllIn(player, reason = "全下等待结算") {
  if (!player.activeInHand || player.folded) {
    return false;
  }
  if (player.bankroll > 0) {
    player.isAllIn = false;
    return false;
  }

  player.isAllIn = true;
  player.isBusted = false;
  player.lastActionText = reason;
  return true;
}

function collectToPot(room, player, amount, reason) {
  const expected = Math.max(0, Math.floor(amount));
  if (!expected) {
    return { paid: 0, short: false, allIn: player.isAllIn };
  }

  const paid = Math.min(player.bankroll, expected);
  player.bankroll -= paid;
  room.game.pot += paid;
  player.commitment += paid;

  const allIn = setPlayerAllIn(player, `${reason} 后全下等待结算`);
  return { paid, short: paid < expected, allIn };
}

function transferBetweenPlayers(fromPlayer, toPlayer, amount, reason) {
  const expected = Math.max(0, Math.floor(amount));
  if (!expected) {
    return { paid: 0, short: false, allIn: fromPlayer.isAllIn };
  }

  const paid = Math.min(fromPlayer.bankroll, expected);
  fromPlayer.bankroll -= paid;
  toPlayer.bankroll += paid;
  const allIn = setPlayerAllIn(fromPlayer, `${reason} 后全下等待结算`);
  if (toPlayer.bankroll > 0) {
    toPlayer.isBusted = false;
  }
  return { paid, short: paid < expected, allIn };
}

function applySpecialRewards(room) {
  const seatedPlayers = getSeatedPlayers(room);
  const rewardPlayers = seatedPlayers.filter((player) => getSpecialReward(player.hand) > 0);

  rewardPlayers.forEach((winner) => {
    const reward = getSpecialReward(winner.hand);
    const rewardLabel = getSpecialRewardLabel(winner.hand);
    let totalPaid = 0;

    seatedPlayers.forEach((payer) => {
      if (payer.id === winner.id || payer.bankroll <= 0) {
        return;
      }

      const payment = transferBetweenPlayers(payer, winner, reward, "特殊结算");
      totalPaid += payment.paid;
    });

    addPrivateNotice(
      room,
      winner.sessionId,
      `你触发了${rewardLabel}，本轮从其他玩家处额外获得 ${formatMoney(totalPaid)}。`,
    );
  });

  seatedPlayers.forEach((player) => {
    if (!player.hand.length || player.folded) {
      return;
    }
    player.activeInHand = true;
    player.isBusted = false;
    if (player.bankroll <= 0) {
      setPlayerAllIn(player, "赏金结算后全下等待结算");
    }
  });
}

function pruneRoundQueue(room) {
  room.game.roundQueue = room.game.roundQueue.filter((playerId) => {
    const player = getPlayer(room, playerId);
    return player && player.activeInHand && !player.folded && !player.isAllIn;
  });
}

function getBestPlayers(players) {
  if (!players.length) {
    return [];
  }

  let winners = [players[0]];
  players.slice(1).forEach((player) => {
    const comparison = compareHands(player.hand, winners[0].hand);
    if (comparison > 0) {
      winners = [player];
    } else if (comparison === 0) {
      winners.push(player);
    }
  });

  return winners.sort((left, right) => left.seatIndex - right.seatIndex);
}

function distributeSidePots(room) {
  const contributors = getSeatedPlayers(room).filter((player) => player.commitment > 0);
  const levels = [...new Set(contributors.map((player) => player.commitment).filter(Boolean))].sort((a, b) => a - b);
  const winnings = new Map();
  const pots = [];

  let previous = 0;
  levels.forEach((level) => {
    const contributorsAtLevel = contributors.filter((player) => player.commitment >= level);
    const potAmount = (level - previous) * contributorsAtLevel.length;
    previous = level;

    if (!potAmount) {
      return;
    }

    const eligiblePlayers = contributorsAtLevel.filter((player) => !player.folded);
    if (!eligiblePlayers.length) {
      return;
    }

    const winners = getBestPlayers(eligiblePlayers);
    const share = Math.floor(potAmount / winners.length);
    let remainder = potAmount % winners.length;

    winners.forEach((winner) => {
      const payout = share + (remainder > 0 ? 1 : 0);
      if (remainder > 0) {
        remainder -= 1;
      }
      winner.bankroll += payout;
      winnings.set(winner.id, (winnings.get(winner.id) ?? 0) + payout);
    });

    pots.push({ amount: potAmount, winners });
  });

  return { winnings, pots };
}

function formatWinningsSummary(room, winnings) {
  const entries = [...winnings.entries()]
    .map(([playerId, amount]) => {
      const player = getPlayer(room, playerId);
      return player ? { name: player.name, amount, seatIndex: player.seatIndex } : null;
    })
    .filter(Boolean)
    .sort((left, right) => {
      if (right.amount !== left.amount) {
        return right.amount - left.amount;
      }
      return left.seatIndex - right.seatIndex;
    });

  return entries.length
    ? entries.map((entry) => `${entry.name} 赢得 ${formatMoney(entry.amount)}`).join("，")
    : "无人赢得底池";
}

function formatSidePotSummary(pots) {
  if (pots.length <= 1) {
    return "";
  }

  return pots
    .map((pot, index) => `${index === 0 ? "主池" : `边池 ${index}`}${formatMoney(pot.amount)} -> ${pot.winners.map((winner) => winner.name).join("、")}`)
    .join("；");
}

function finishGame(room, reason) {
  if (room.game.phase === "finished") {
    return;
  }

  const contenders = getSeatedPlayers(room).filter((player) => player.hand.length && !player.folded);
  if (!contenders.length) {
    room.game.phase = "finished";
    room.game.resultMessage = reason;
    room.game.roundQueue = [];
    room.game.pot = 0;
    resetShowdownVotes(room);
    addLog(room, reason, "warn");
    return;
  }

  const { winnings, pots } = distributeSidePots(room);
  const summary = formatWinningsSummary(room, winnings);
  const sidePotSummary = formatSidePotSummary(pots);

  room.game.phase = "finished";
  room.game.resultMessage = `${reason}，${summary}。`;
  room.game.roundQueue = [];
  room.game.pot = 0;
  resetShowdownVotes(room);

  if (sidePotSummary) {
    addLog(room, `本局按边池结算：${sidePotSummary}。`, "system");
  }
  addLog(room, `${reason}，${summary}。`, "success");

  room.players.forEach((player) => {
    const payout = winnings.get(player.id) ?? 0;
    player.activeInHand = false;
    player.isAllIn = false;
    player.isBusted = player.bankroll <= 0;
    if (payout > 0) {
      player.lastActionText = `本局赢得 ${formatMoney(payout)}`;
      return;
    }
    if (player.folded) {
      player.lastActionText = "本局已弃牌";
      return;
    }
    if (player.hand.length) {
      player.lastActionText = `本局开牌 · ${player.lastHandLabel}`;
      return;
    }
    if (player.bankroll <= 0 && player.seatIndex !== null) {
      player.lastActionText = "等待补码";
    }
  });

  scheduleAutoNextHand(room);
}

function checkImmediateShowdown(room) {
  if (room.game.phase !== "inHand") {
    return false;
  }

  const activePlayers = getActivePlayers(room);
  if (activePlayers.length <= 1) {
    finishGame(
      room,
      activePlayers.length === 1
        ? `${activePlayers[0].name} 成为场上最后一位玩家`
        : "场上已经没有继续留在局中的玩家",
    );
    return true;
  }

  if (activePlayers.length === 2 && activePlayers.some((player) => player.isAllIn)) {
    finishGame(room, "只剩 1 对 1，直接开牌比大小");
    return true;
  }

  return false;
}

function beginNextRound(room) {
  resetShowdownVotes(room);
  room.game.round += 1;
  const actionablePlayers = getActionablePlayers(room);
  const roundStarterSeatIndex = getNextSeatIndex(actionablePlayers, room.game.roundStarterSeatIndex);
  room.game.roundStarterSeatIndex = roundStarterSeatIndex;
  room.game.roundQueue = createRoundQueue(room, roundStarterSeatIndex);

  if (!room.game.roundQueue.length) {
    finishGame(room, "所有仍在场玩家都已全下，直接开牌比大小");
    return;
  }

  room.game.resultMessage = `第 ${room.game.round} 轮开始`;
  const starter = actionablePlayers.find((player) => player.seatIndex === roundStarterSeatIndex);
  addLog(room, `第 ${room.game.round} 轮开始，由 ${starter?.name ?? "当前先手"} 率先行动，之后顺时针继续。`, "system");
}

function completeTurn(room, actorId) {
  resetShowdownVotes(room);
  room.game.roundQueue = room.game.roundQueue.filter((playerId) => playerId !== actorId);
  pruneRoundQueue(room);

  if (checkImmediateShowdown(room)) {
    return;
  }

  if (!room.game.roundQueue.length) {
    const activePlayers = getActivePlayers(room);
    if (activePlayers.some((player) => player.isAllIn) || !getActionablePlayers(room).length) {
      finishGame(room, "本轮行动完成，进入开牌比大小");
      return;
    }
    beginNextRound(room);
  }
}

function prepareHand(room) {
  resetPerHandState(room);
  room.game.phase = "inHand";
  room.game.round = 1;
  room.game.pot = 0;
  room.game.roundQueue = [];
  room.game.resultMessage = "系统发牌中";

  const seatedPlayers = getSeatedPlayers(room);
  const handStarterSeatIndex = getNextSeatIndex(seatedPlayers, room.game.handStarterSeatIndex);
  room.game.handStarterSeatIndex = handStarterSeatIndex;
  room.game.roundStarterSeatIndex = handStarterSeatIndex;
  const { hands } = dealHands(seatedPlayers.map((player) => player.id));

  seatedPlayers.forEach((player) => {
    player.hand = hands.get(player.id) ?? [];
    player.activeInHand = player.bankroll > 0;
    player.folded = player.bankroll <= 0;
    player.hasSeen = false;
    player.isAllIn = false;
    player.commitment = 0;
    player.peekedTargetIds = [];
    player.peekedBy = [];
    player.lastActionText = "已收到 3 张底牌";
    player.lastHandLabel = evaluateHand(player.hand).categoryLabel;
  });

  seatedPlayers.forEach((player) => {
    if (!player.activeInHand) {
      return;
    }
    const result = collectToPot(room, player, BLIND_CALL, "首轮强制下注");
    if (result.short) {
      addLog(
        room,
        `${player.name} 首轮应付 ${formatMoney(BLIND_CALL)}，实际只交出 ${formatMoney(result.paid)}，当前全下等待结算。`,
        "warn",
      );
    } else if (player.isAllIn) {
      player.lastActionText = `首轮强制下注 ${formatMoney(BLIND_CALL)} 后全下`;
    } else {
      player.lastActionText = `首轮强制下注 ${formatMoney(BLIND_CALL)}`;
    }
  });

  applySpecialRewards(room);

  if (checkImmediateShowdown(room)) {
    return;
  }

  room.game.round = 2;
  room.game.roundQueue = createRoundQueue(room, room.game.roundStarterSeatIndex);

  if (!room.game.roundQueue.length) {
    finishGame(room, "所有仍在场玩家都已全下，直接开牌比大小");
    return;
  }

  room.game.resultMessage = "第 2 轮开始";
  const starter = getActionablePlayers(room).find((player) => player.seatIndex === room.game.roundStarterSeatIndex);
  addLog(
    room,
    `首轮强制下注完成，第 2 轮开始。${starter?.name ?? "当前先手"} 先行动，之后顺时针轮转。玩家可以暗跟 20、看自己的牌、查看别人 2 张牌，或发起提前开牌投票。`,
    "system",
  );
}

function ensurePrivateView(room, sessionId) {
  if (!room.game.privateViews[sessionId]) {
    room.game.privateViews[sessionId] = {};
  }
  return room.game.privateViews[sessionId];
}

function createRoom(roomName, ownerName, bankroll, sessionId) {
  const roomCode = generateRoomCode();
  const owner = createPlayer(sessionId, ownerName, bankroll, createAvatarState(0));
  const now = Date.now();
  const room = {
    code: roomCode,
    name: roomName,
    ownerSessionId: sessionId,
    players: [owner],
    seats: Array(SEAT_COUNT).fill(null),
    chat: [],
    settings: createRoomSettings(),
    game: createInitialGameState(),
    createdAt: now,
    updatedAt: now,
    streams: new Set(),
    nextHandTimer: null,
  };

  rooms.set(roomCode, room);
  addLog(room, `房间 ${roomName} 已创建，房主是 ${ownerName}，房间号 ${roomCode}。`, "success");
  return room;
}

function joinRoom(room, sessionId, name, bankroll) {
  const existingPlayer = getPlayerBySession(room, sessionId);
  if (existingPlayer) {
    throw new Error("当前浏览器标签已经在这个房间里了。若要模拟另一位玩家，请使用新的标签页、无痕窗口或另一台设备。");
  }

  const duplicated = room.players.some(
    (player) => player.name.trim().toLowerCase() === name.trim().toLowerCase(),
  );
  if (duplicated) {
    throw new Error("这个玩家名字已经存在，请换一个。");
  }

  const player = createPlayer(sessionId, name, bankroll, createAvatarState(room.players.length));
  room.players.push(player);
  addLog(room, `${player.name} 通过房间号加入了 ${room.name}，现在可以安排入座。`, "success");
  return player;
}

function assignSeat(room, playerId, seatIndex) {
  const player = getPlayer(room, playerId);
  if (!player) {
    throw new Error("没找到要安排的玩家。");
  }
  if (room.game.phase === "inHand") {
    throw new Error("牌局进行中，暂时不能调整座位。");
  }
  if (seatIndex < 0 || seatIndex >= room.seats.length) {
    throw new Error("座位编号不合法。");
  }
  if (room.seats[seatIndex]) {
    throw new Error("这个座位已经有人了。");
  }
  if (player.seatIndex !== null) {
    room.seats[player.seatIndex] = null;
  }

  room.seats[seatIndex] = player.id;
  player.seatIndex = seatIndex;
  player.lastActionText = `已落座 ${seatLabel(seatIndex)}`;
  addLog(room, `${player.name} 落座到 ${seatLabel(seatIndex)}。`, "success");
}

function removeSeat(room, seatIndex) {
  if (room.game.phase === "inHand") {
    throw new Error("牌局进行中，不能撤下座位。");
  }

  const occupantId = room.seats[seatIndex];
  const player = getPlayer(room, occupantId);
  room.seats[seatIndex] = null;
  if (player) {
    player.seatIndex = null;
    player.lastActionText = "已从牌桌撤下";
    addLog(room, `${player.name} 离开了 ${seatLabel(seatIndex)}。`, "warn");
  }
}

function adjustPlayerBankroll(room, playerId, mode, amount) {
  if (room.game.phase === "inHand") {
    throw new Error("牌局进行中，暂时不能编辑筹码。");
  }

  const player = getPlayer(room, playerId);
  if (!player) {
    throw new Error("没找到要编辑的玩家。");
  }

  const numericAmount = Math.floor(Number(amount));
  if (!Number.isFinite(numericAmount)) {
    throw new Error("请输入合法的筹码数字。");
  }

  const before = player.bankroll;
  let next = before;

  if (mode === "set") {
    next = Math.max(0, numericAmount);
  } else if (mode === "delta") {
    next = Math.max(0, before + numericAmount);
  } else {
    throw new Error("未知的筹码编辑模式。");
  }

  player.bankroll = next;
  player.isBusted = next <= 0;
  player.isAllIn = false;
  player.lastActionText = next > 0 ? `筹码调整为 ${formatMoney(next)}` : "等待补码";

  if (mode === "set") {
    addLog(room, `${player.name} 的筹码被调整为 ${formatMoney(next)}。`, "system");
  } else {
    const deltaLabel = numericAmount >= 0 ? `增加 ${formatMoney(Math.abs(numericAmount))}` : `减少 ${formatMoney(Math.abs(numericAmount))}`;
    addLog(room, `${player.name} 的筹码${deltaLabel}，从 ${formatMoney(before)} 变为 ${formatMoney(next)}。`, "system");
  }
}

function removePlayer(room, player) {
  if (player.seatIndex !== null) {
    room.seats[player.seatIndex] = null;
  }

  room.players = room.players.filter((entry) => entry.id !== player.id);
  room.game.roundQueue = room.game.roundQueue.filter((playerId) => playerId !== player.id);
  delete room.game.showdownVotes[player.id];
  Object.values(room.game.privateViews).forEach((viewMap) => {
    delete viewMap[player.id];
  });
}

function handleLeaveRoom(room, sessionId) {
  const player = getPlayerBySession(room, sessionId);
  if (!player) {
    return;
  }
  if (room.game.phase === "inHand") {
    throw new Error("牌局进行中，暂时不能退出房间。");
  }

  const isOwner = room.ownerSessionId === sessionId;
  addLog(room, `${player.name} 离开了房间。`, "warn");
  removePlayer(room, player);

  room.streams.forEach((stream) => {
    if (stream.sessionId === sessionId) {
      sendSse(stream.res, "room_closed", { reason: "你已经退出房间。" });
      stream.res.end();
      room.streams.delete(stream);
    }
  });

  if (!room.players.length || isOwner) {
    closeRoom(room, "房主已解散房间。");
  }
}

function closeRoom(room, reason = "房间已关闭。") {
  clearAutoNextHand(room);
  rooms.delete(room.code);
  room.streams.forEach((stream) => {
    sendSse(stream.res, "room_closed", { reason });
    stream.res.end();
  });
  room.streams.clear();
}

function broadcastPresence(room) {
  const payload = buildPresenceSnapshot(room);
  room.streams.forEach((stream) => {
    sendSse(stream.res, "presence", payload);
  });
}

function serializeCard(card) {
  return {
    rankLabel: card.rankLabel,
    suitSymbol: card.suitSymbol,
    color: card.color,
    label: card.label,
  };
}

function getViewerReveal(room, sessionId, player) {
  if (room.game.phase === "finished") {
    return {
      indices: [0, 1, 2],
      note: player.lastHandLabel ? `已摊牌 · ${player.lastHandLabel}` : "已摊牌",
    };
  }

  const visibleIndices = new Set();
  const noteParts = [];

  if (sessionId === player.sessionId && player.hasSeen) {
    visibleIndices.add(0);
    visibleIndices.add(1);
    visibleIndices.add(2);
    noteParts.push(player.lastHandLabel ? `你已看牌 · ${player.lastHandLabel}` : "你已看牌");
    player.peekedBy.forEach((entry) => {
      noteParts.push(`${entry.actorName} 看了你的${formatPeekPositions(entry.indices)}`);
    });
  }

  const sessionViews = room.game.privateViews[sessionId] ?? {};
  const extraReveal = sessionViews[player.id];
  if (extraReveal) {
    extraReveal.indices.forEach((index) => visibleIndices.add(index));
    if (extraReveal.note) {
      noteParts.push(extraReveal.note);
    }
  }

  return {
    indices: [...visibleIndices].sort((left, right) => left - right),
    note: noteParts.join(" · "),
  };
}

function createPlayerView(room, player, sessionId) {
  const reveal = getViewerReveal(room, sessionId, player);
  const visible = new Set(reveal.indices);

  return {
    id: player.id,
    name: player.name,
    bankroll: player.bankroll,
    seatIndex: player.seatIndex,
    status: getPlayerStatus(room, player),
    hasSeen: player.hasSeen,
    activeInHand: player.activeInHand,
    folded: player.folded,
    isBusted: player.isBusted,
    isAllIn: player.isAllIn,
    commitment: player.commitment,
    peekedTargetIds: [...player.peekedTargetIds],
    lastActionText: player.lastActionText,
    revealNote: reveal.note,
    avatar: createAvatarView(player),
    cards: player.hand.map((card, index) => (visible.has(index) ? serializeCard(card) : null)),
  };
}

function buildRoomView(room, sessionId) {
  const viewer = getPlayerBySession(room, sessionId);
  const currentActor = getCurrentActor(room);
  const waitingPlayers = getWaitingPlayers(room).map((player) => createPlayerView(room, player, sessionId));
  const players = room.players.map((player) => createPlayerView(room, player, sessionId));
  const showdownEligiblePlayers = getShowdownEligiblePlayers(room);
  const showdownVoterNames = showdownEligiblePlayers
    .filter((player) => room.game.showdownVotes[player.id])
    .map((player) => player.name);

  return {
    room: {
      code: room.code,
      name: room.name,
      ownerName: getPlayerBySession(room, room.ownerSessionId)?.name ?? "",
      phase: room.game.phase,
    },
    settings: {
      autoNextHand: Boolean(room.settings.autoNextHand),
      autoNextDelayMs: Number(room.settings.autoNextDelayMs ?? 4500),
    },
    viewer: {
      sessionId,
      isOwner: room.ownerSessionId === sessionId,
      playerId: viewer?.id ?? null,
      playerName: viewer?.name ?? null,
      privateNotice: room.game.privateNotices[sessionId] ?? "",
    },
    players,
    waitingPlayers,
    seats: room.seats.map((playerId) => {
      if (!playerId) {
        return null;
      }
      const player = getPlayer(room, playerId);
      return player ? createPlayerView(room, player, sessionId) : null;
    }),
    game: {
      phase: room.game.phase,
      round: room.game.round,
      pot: room.game.pot,
      autoStartAt: room.game.autoStartAt,
      resultMessage: room.game.resultMessage,
      currentActorId: currentActor?.id ?? null,
      currentActorName: currentActor?.name ?? null,
      logs: room.game.logs,
      showdownVoteCount: showdownVoterNames.length,
      showdownEligibleCount: showdownEligiblePlayers.length,
      showdownVoterNames,
      showdownRequestedByViewer: viewer ? Boolean(room.game.showdownVotes[viewer.id]) : false,
    },
    limits: {
      blindCall: BLIND_CALL,
      seenCall: SEEN_CALL,
      peekFee: PEEK_FEE,
    },
    chat: room.chat,
    canStart: getRoomReadyToStart(room),
  };
}

function sendSse(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function broadcastRoom(room) {
  room.streams.forEach((stream) => {
    sendSse(stream.res, "state", buildRoomView(room, stream.sessionId));
  });
}

function assertRoom(code) {
  const room = rooms.get(code.toUpperCase());
  if (!room) {
    throw new Error("房间不存在，可能已经关闭。");
  }
  return room;
}

function assertOwner(room, sessionId) {
  if (room.ownerSessionId !== sessionId) {
    throw new Error("只有房主可以执行这个操作。");
  }
}

function assertCurrentActor(room, sessionId) {
  const actor = getCurrentActor(room);
  if (!actor) {
    throw new Error("当前没有可行动的玩家。");
  }
  if (actor.sessionId !== sessionId) {
    throw new Error(`现在轮到 ${actor.name} 操作。`);
  }
  return actor;
}

function assertShowdownParticipant(room, sessionId) {
  if (room.game.phase !== "inHand") {
    throw new Error("当前不是牌局进行阶段。");
  }

  const player = getPlayerBySession(room, sessionId);
  if (!player || !player.activeInHand || player.folded) {
    throw new Error("只有仍在场的玩家才能参与提前开牌投票。");
  }
  return player;
}

function executeAction(room, sessionId, payload) {
  const action = payload.action;

  if (action === "send_chat") {
    const sender = getPlayerBySession(room, sessionId);
    if (!sender) {
      throw new Error("你还没有加入这个房间。");
    }

    const text = String(payload.text ?? "").trim();
    if (!text) {
      throw new Error("聊天内容不能为空。");
    }
    if (text.length > 180) {
      throw new Error("聊天内容请控制在 180 个字以内。");
    }

    addChatEntry(room, sender, text);
    setAvatarBubble(sender, text.slice(0, 18), "chat", 5400);
    setAvatarEffect(sender, "wave", 1100);
    return;
  }

  if (action === "move_avatar") {
    const player = getPlayerBySession(room, sessionId);
    if (!player) {
      throw new Error("你还没有加入这个房间。");
    }

    player.avatar.x = clampAvatarValue(payload.x);
    player.avatar.y = clampAvatarValue(payload.y);
    player.avatar.facing = payload.facing === "left" ? "left" : "right";
    return { persist: false, broadcast: "presence" };
  }

  if (action === "avatar_emote") {
    const player = getPlayerBySession(room, sessionId);
    if (!player) {
      throw new Error("你还没有加入这个房间。");
    }

    if (payload.x !== undefined) {
      player.avatar.x = clampAvatarValue(payload.x);
    }
    if (payload.y !== undefined) {
      player.avatar.y = clampAvatarValue(payload.y);
    }
    if (payload.facing !== undefined) {
      player.avatar.facing = payload.facing === "left" ? "left" : "right";
    }

    const type = String(payload.type ?? "").trim();
    if (type === "hello") {
      setAvatarBubble(player, "你好呀", "hello", 2200);
      setAvatarEffect(player, "wave", 1100);
      return { persist: false, broadcast: "presence" };
    }

    if (type === "heart") {
      setAvatarBubble(player, "送你爱心", "heart", 2400);
      setAvatarEffect(player, "heart", 1400);
      return { persist: false, broadcast: "presence" };
    }

    if (type === "dance") {
      setAvatarBubble(player, "摇摆一下", "dance", 2200);
      setAvatarEffect(player, "dance", 1500);
      return { persist: false, broadcast: "presence" };
    }

    if (type === "cheer") {
      setAvatarBubble(player, "耶！", "cheer", 2000);
      setAvatarEffect(player, "cheer", 1200);
      return { persist: false, broadcast: "presence" };
    }

    const target = getNearestAvatarTarget(room, player);
    if (type === "splash") {
      setAvatarBubble(player, target ? `泼水给 ${target.name}` : "泼水！", "splash", 2200);
      setAvatarEffect(player, "splash-cast", 950);
      if (target) {
        setAvatarEffect(target, "splash", 1400);
      }
      return { persist: false, broadcast: "presence" };
    }

    if (type === "bonk") {
      setAvatarBubble(player, target ? `敲一下 ${target.name}` : "轻轻敲一下", "bonk", 2200);
      setAvatarEffect(player, "bonk-cast", 900);
      if (target) {
        setAvatarEffect(target, "bonk", 1400);
      }
      return { persist: false, broadcast: "presence" };
    }

    throw new Error("未知的小人互动动作。");
  }

  if (action === "seat_player") {
    assertOwner(room, sessionId);
    assignSeat(room, payload.playerId, Number(payload.seatIndex));
    return;
  }

  if (action === "remove_seat") {
    assertOwner(room, sessionId);
    removeSeat(room, Number(payload.seatIndex));
    return;
  }

  if (action === "edit_bankroll") {
    assertOwner(room, sessionId);
    adjustPlayerBankroll(room, payload.playerId, String(payload.mode ?? "set"), Number(payload.amount));
    return;
  }

  if (action === "start_hand") {
    assertOwner(room, sessionId);
    if (!getRoomReadyToStart(room)) {
      throw new Error("至少需要 2 位已落座玩家，而且每位玩家本金不能低于 20。");
    }
    prepareHand(room);
    return;
  }

  if (action === "dissolve_room") {
    assertOwner(room, sessionId);
    closeRoom(room, "房主已解散房间。");
    return;
  }

  if (action === "leave_room") {
    handleLeaveRoom(room, sessionId);
    return;
  }

  if (action === "toggle_showdown_vote") {
    const voter = assertShowdownParticipant(room, sessionId);
    if (room.game.showdownVotes[voter.id]) {
      delete room.game.showdownVotes[voter.id];
      addLog(room, `${voter.name} 取消了提前开牌投票。`, "system");
    } else {
      room.game.showdownVotes[voter.id] = true;
      addLog(room, `${voter.name} 同意提前开牌比大小。`, "system");
    }

    const eligiblePlayers = getShowdownEligiblePlayers(room);
    if (eligiblePlayers.length >= 2 && eligiblePlayers.every((player) => room.game.showdownVotes[player.id])) {
      finishGame(room, "全员同意提前开牌比大小");
    }
    return;
  }

  const actor = assertCurrentActor(room, sessionId);

  if (action === "blind_call") {
    const result = collectToPot(room, actor, BLIND_CALL, "暗跟");
    if (result.short) {
      addLog(room, `${actor.name} 暗跟时只拿出 ${formatMoney(result.paid)}，当前全下等待结算。`, "warn");
    } else if (actor.isAllIn) {
      actor.lastActionText = `暗跟 ${formatMoney(BLIND_CALL)} 后全下`;
      addLog(room, `${actor.name} 暗跟 ${formatMoney(BLIND_CALL)} 后全下等待结算。`, "warn");
    } else {
      actor.lastActionText = `暗跟 ${formatMoney(BLIND_CALL)}`;
      addLog(room, `${actor.name} 继续暗跟 ${formatMoney(BLIND_CALL)}。`, "info");
    }
    completeTurn(room, actor.id);
    return;
  }

  if (action === "see_cards") {
    if (actor.hasSeen) {
      throw new Error("你已经看过自己的牌了。");
    }
    actor.hasSeen = true;
    actor.lastActionText = "已看牌，等待后续选择";
    addLog(room, `${actor.name} 看了自己的牌。`, "system");
    return;
  }

  if (action === "seen_call") {
    if (!actor.hasSeen) {
      throw new Error("先看自己的牌，才能使用这个操作。");
    }
    const result = collectToPot(room, actor, SEEN_CALL, "看牌后跟注");
    if (result.short) {
      addLog(room, `${actor.name} 看牌后只补了 ${formatMoney(result.paid)}，当前全下等待结算。`, "warn");
    } else if (actor.isAllIn) {
      actor.lastActionText = `看牌后跟注 ${formatMoney(SEEN_CALL)} 并全下`;
      addLog(room, `${actor.name} 看牌后跟注 ${formatMoney(SEEN_CALL)} 并全下等待结算。`, "warn");
    } else {
      actor.lastActionText = `看牌后跟注 ${formatMoney(SEEN_CALL)}`;
      addLog(room, `${actor.name} 看牌后继续跟注 ${formatMoney(SEEN_CALL)}。`, "info");
    }
    completeTurn(room, actor.id);
    return;
  }

  if (action === "peek_opponent") {
    if (!actor.hasSeen) {
      throw new Error("先看自己的牌，才能查看别人 2 张。");
    }
    const target = getPlayer(room, payload.targetPlayerId);
    if (!target || target.id === actor.id || !target.activeInHand || target.folded) {
      throw new Error("目标玩家当前不能被查看。");
    }
    if (actor.peekedTargetIds.includes(target.id)) {
      throw new Error(`你本局已经看过 ${target.name} 的牌了，不能再看同一个人。`);
    }

    const indices = Array.isArray(payload.indices) ? payload.indices.map(Number).sort((a, b) => a - b) : [];
    const key = indices.join(",");
    if (!PEEK_CHOICES.has(key)) {
      throw new Error("请选择合法的两张牌位。");
    }

    actor.peekedTargetIds.push(target.id);
    const privateView = ensurePrivateView(room, sessionId);
    privateView[target.id] = {
      indices,
      note: `你已看过 ${target.name} 的${formatPeekPositions(indices)}`,
    };

    target.peekedBy = target.peekedBy.filter((entry) => entry.actorId !== actor.id);
    target.peekedBy.push({
      actorId: actor.id,
      actorName: actor.name,
      indices,
    });

    const peekCharge = collectToPot(room, actor, PEEK_FEE, "查看别人 2 张");
    const continueCharge = collectToPot(room, actor, SEEN_CALL, "查看别人牌后继续跟注");

    actor.lastActionText = `查看了 ${target.name} 的 2 张牌`;
    target.lastActionText = `被 ${actor.name} 查看了 2 张牌`;

    if (peekCharge.short || continueCharge.short || actor.isAllIn) {
      addLog(room, `${actor.name} 查看了 ${target.name} 的 2 张牌，并当前全下等待结算。`, "special");
    } else {
      addLog(room, `${actor.name} 查看了 ${target.name} 的 2 张牌。`, "special");
    }

    completeTurn(room, actor.id);
    return;
  }

  if (action === "fold") {
    actor.activeInHand = false;
    actor.folded = true;
    actor.isAllIn = false;
    actor.lastActionText = "主动弃牌";
    addLog(room, `${actor.name} 选择弃牌。`, "warn");
    completeTurn(room, actor.id);
    return;
  }

  throw new Error("未知操作。");
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];

    req.on("data", (chunk) => {
      chunks.push(chunk);
      const size = chunks.reduce((sum, item) => sum + item.length, 0);
      if (size > 1_000_000) {
        reject(new Error("请求体过大。"));
        req.destroy();
      }
    });

    req.on("end", () => {
      if (!chunks.length) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("请求 JSON 格式错误。"));
      }
    });

    req.on("error", reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

async function serveFile(res, filePath) {
  const content = await readFile(filePath);
  const ext = path.extname(filePath);
  const contentType =
    {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".json": "application/json; charset=utf-8",
    }[ext] ?? "application/octet-stream";

  res.writeHead(200, { "Content-Type": contentType });
  res.end(content);
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/health") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/rooms") {
    const body = await readJson(req);
    const roomName = String(body.roomName ?? "").trim();
    const ownerName = String(body.ownerName ?? "").trim();
    const sessionId = String(body.sessionId ?? "").trim();
    const bankroll = Number(body.bankroll ?? 500);

    if (!roomName || !ownerName || !sessionId) {
      throw new Error("创建房间需要房间名、房主名和会话信息。");
    }
    if (!Number.isFinite(bankroll) || bankroll < BLIND_CALL) {
      throw new Error("本金至少需要 20。");
    }

    const existingRoom = [...rooms.values()].find((room) => getPlayerBySession(room, sessionId));
    if (existingRoom) {
      throw new Error("你已经在一个房间里了，请先退出当前房间。");
    }

    const room = createRoom(roomName, ownerName, Math.floor(bankroll), sessionId);
    await persistRooms();
    sendJson(res, 200, { ok: true, roomCode: room.code, state: buildRoomView(room, sessionId) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/rooms/join") {
    const body = await readJson(req);
    const roomCode = String(body.roomCode ?? "").trim().toUpperCase();
    const playerName = String(body.playerName ?? "").trim();
    const sessionId = String(body.sessionId ?? "").trim();
    const bankroll = Number(body.bankroll ?? 500);

    if (!roomCode || !playerName || !sessionId) {
      throw new Error("加入房间需要房间号、玩家名和会话信息。");
    }
    if (!Number.isFinite(bankroll) || bankroll < BLIND_CALL) {
      throw new Error("本金至少需要 20。");
    }

    const room = assertRoom(roomCode);
    const existingRoom = [...rooms.values()].find(
      (entry) => entry.code !== room.code && getPlayerBySession(entry, sessionId),
    );
    if (existingRoom) {
      throw new Error("你已经在别的房间里了，请先退出当前房间。");
    }

    joinRoom(room, sessionId, playerName, Math.floor(bankroll));
    await persistRooms();
    broadcastRoom(room);
    sendJson(res, 200, { ok: true, roomCode: room.code, state: buildRoomView(room, sessionId) });
    return;
  }

  const roomMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)$/);
  if (req.method === "GET" && roomMatch) {
    const room = assertRoom(roomMatch[1]);
    const sessionId = String(url.searchParams.get("sessionId") ?? "").trim();
    if (!sessionId || !getPlayerBySession(room, sessionId)) {
      throw new Error("你还没有加入这个房间。");
    }
    sendJson(res, 200, { ok: true, state: buildRoomView(room, sessionId) });
    return;
  }

  const streamMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)\/events$/);
  if (req.method === "GET" && streamMatch) {
    const room = assertRoom(streamMatch[1]);
    const sessionId = String(url.searchParams.get("sessionId") ?? "").trim();
    if (!sessionId || !getPlayerBySession(room, sessionId)) {
      throw new Error("你还没有加入这个房间。");
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.write("\n");

    const stream = { res, sessionId };
    room.streams.add(stream);
    sendSse(res, "state", buildRoomView(room, sessionId));

    req.on("close", () => {
      room.streams.delete(stream);
    });
    return;
  }

  const actionMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)\/actions$/);
  if (req.method === "POST" && actionMatch) {
    const room = assertRoom(actionMatch[1]);
    const body = await readJson(req);
    const sessionId = String(body.sessionId ?? "").trim();
    if (!sessionId || !getPlayerBySession(room, sessionId)) {
      throw new Error("你还没有加入这个房间。");
    }

    const actionResult = executeAction(room, sessionId, body);
    if (actionResult?.persist !== false) {
      await persistRooms();
    }
    if (rooms.has(room.code)) {
      if (actionResult?.broadcast === "presence") {
        broadcastPresence(room);
      } else {
        broadcastRoom(room);
      }
      if (getPlayerBySession(room, sessionId)) {
        sendJson(res, 200, {
          ok: true,
          ...(actionResult?.broadcast === "presence"
            ? { presence: buildPresenceSnapshot(room) }
            : { state: buildRoomView(room, sessionId) }),
        });
      } else {
        sendJson(res, 200, { ok: true, left: true });
      }
    } else {
      sendJson(res, 200, { ok: true, closed: true });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "接口不存在。" });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!req.url) {
      sendJson(res, 400, { ok: false, error: "请求地址无效。" });
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }

    const allowedRoots = ["/client/", "/shared/"];
    if (url.pathname === "/" || url.pathname === "/index.html") {
      await serveFile(res, path.join(rootDir, "index.html"));
      return;
    }

    if (allowedRoots.some((prefix) => url.pathname.startsWith(prefix))) {
      const safePath = path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
      await serveFile(res, path.join(rootDir, safePath));
      return;
    }

    sendJson(res, 404, { ok: false, error: "页面不存在。" });
  } catch (error) {
    sendJson(res, 400, {
      ok: false,
      error: error instanceof Error ? error.message : "服务器处理失败。",
    });
  }
});

await loadPersistedRooms();

server.listen(PORT, HOST, () => {
  console.log(`皇家炸金花联机房间已启动: http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
  console.log(`房间持久化文件: ${ROOMS_DATA_FILE}`);
});
