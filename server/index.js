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
    showdownVotes: {},
  };
}

function createBootLog() {
  return {
    id: "boot",
    tone: "system",
    text: "房间已经准备好，分享房间号给朋友，让大家用不同设备直接加入。",
  };
}

function formatMoney(amount) {
  return `¥${amount}`;
}

function seatLabel(seatIndex) {
  return `座位 ${seatIndex + 1}`;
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

function createPlayer(sessionId, name, bankroll) {
  return {
    id: randomUUID(),
    sessionId,
    name,
    bankroll,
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
    players: Array.isArray(snapshot.players) ? snapshot.players : [],
    seats: Array.isArray(snapshot.seats) ? snapshot.seats : Array(SEAT_COUNT).fill(null),
    game: {
      ...createInitialGameState(),
      ...game,
      logs: Array.isArray(game.logs) && game.logs.length ? game.logs : [createBootLog()],
      privateViews: game.privateViews ?? {},
      showdownVotes: game.showdownVotes ?? {},
    },
    createdAt: Number(snapshot.createdAt ?? Date.now()),
    updatedAt: Number(snapshot.updatedAt ?? Date.now()),
    streams: new Set(),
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

function getActivePlayers(room) {
  return getSeatedPlayers(room).filter((player) => player.activeInHand && !player.folded);
}

function getActionablePlayers(room) {
  return getActivePlayers(room).filter((player) => !player.isAllIn);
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

function resetPerHandState(room) {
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
  resetShowdownVotes(room);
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

    seatedPlayers.forEach((payer) => {
      if (payer.id === winner.id || payer.bankroll <= 0) {
        return;
      }

      const payment = transferBetweenPlayers(payer, winner, reward, rewardLabel);
      const fragment = payment.short
        ? `${payer.name} 只付出 ${formatMoney(payment.paid)}`
        : `${payer.name} 支付 ${formatMoney(payment.paid)}`;
      addLog(room, `${winner.name} 拿到${rewardLabel}，${fragment}。`, "special");
    });

    winner.lastActionText = `触发 ${rewardLabel}`;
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
  room.game.roundQueue = getActionablePlayers(room).map((player) => player.id);

  if (!room.game.roundQueue.length) {
    finishGame(room, "所有仍在场玩家都已全下，直接开牌比大小");
    return;
  }

  room.game.resultMessage = `第 ${room.game.round} 轮开始`;
  addLog(room, `第 ${room.game.round} 轮开始。`, "system");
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
  room.game.roundQueue = getActionablePlayers(room).map((player) => player.id);

  if (!room.game.roundQueue.length) {
    finishGame(room, "所有仍在场玩家都已全下，直接开牌比大小");
    return;
  }

  room.game.resultMessage = "第 2 轮开始";
  addLog(
    room,
    "首轮强制下注完成，第 2 轮开始。玩家可以暗跟 20、看自己的牌、查看别人 2 张牌，或发起提前开牌投票。",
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
  const owner = createPlayer(sessionId, ownerName, bankroll);
  const now = Date.now();
  const room = {
    code: roomCode,
    name: roomName,
    ownerSessionId: sessionId,
    players: [owner],
    seats: Array(SEAT_COUNT).fill(null),
    game: createInitialGameState(),
    createdAt: now,
    updatedAt: now,
    streams: new Set(),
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

  const player = createPlayer(sessionId, name, bankroll);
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
  rooms.delete(room.code);
  room.streams.forEach((stream) => {
    sendSse(stream.res, "room_closed", { reason });
    stream.res.end();
  });
  room.streams.clear();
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
    viewer: {
      sessionId,
      isOwner: room.ownerSessionId === sessionId,
      playerId: viewer?.id ?? null,
      playerName: viewer?.name ?? null,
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

    executeAction(room, sessionId, body);
    await persistRooms();
    if (rooms.has(room.code)) {
      broadcastRoom(room);
      if (getPlayerBySession(room, sessionId)) {
        sendJson(res, 200, { ok: true, state: buildRoomView(room, sessionId) });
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
