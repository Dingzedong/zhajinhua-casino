const SUITS = [
  { key: "spades", symbol: "♠", color: "black", label: "黑桃" },
  { key: "hearts", symbol: "♥", color: "red", label: "红桃" },
  { key: "clubs", symbol: "♣", color: "black", label: "梅花" },
  { key: "diamonds", symbol: "♦", color: "red", label: "方片" },
];

const RANKS = [
  { value: 2, label: "2" },
  { value: 3, label: "3" },
  { value: 4, label: "4" },
  { value: 5, label: "5" },
  { value: 6, label: "6" },
  { value: 7, label: "7" },
  { value: 8, label: "8" },
  { value: 9, label: "9" },
  { value: 10, label: "10" },
  { value: 11, label: "J" },
  { value: 12, label: "Q" },
  { value: 13, label: "K" },
  { value: 14, label: "A" },
];

const CATEGORY_LABELS = {
  straightFlush: "同花顺",
  trips: "豹子",
  flush: "同花",
  straight: "顺子",
  pair: "对子",
  highCard: "单张",
};

export function createDeck() {
  return SUITS.flatMap((suit) =>
    RANKS.map((rank) => ({
      suit: suit.key,
      suitLabel: suit.label,
      suitSymbol: suit.symbol,
      color: suit.color,
      rank: rank.value,
      rankLabel: rank.label,
      label: `${rank.label}${suit.symbol}`,
      text: `${suit.label}${rank.label}`,
    })),
  );
}

export function shuffleDeck(inputDeck = createDeck()) {
  const deck = [...inputDeck];
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
  }
  return deck;
}

export function dealHands(playerIds) {
  const deck = shuffleDeck();
  const hands = new Map();

  playerIds.forEach((playerId, playerIndex) => {
    const start = playerIndex * 3;
    hands.set(playerId, deck.slice(start, start + 3));
  });

  return { hands, deck };
}

export function sortCards(cards) {
  return [...cards].sort((left, right) => {
    if (right.rank !== left.rank) {
      return right.rank - left.rank;
    }

    return left.suit.localeCompare(right.suit);
  });
}

function getRankCounts(cards) {
  const counts = new Map();
  cards.forEach((card) => {
    counts.set(card.rank, (counts.get(card.rank) ?? 0) + 1);
  });
  return counts;
}

function getStraightInfo(cards) {
  const uniqueRanks = [...new Set(cards.map((card) => card.rank))].sort((a, b) => a - b);
  if (uniqueRanks.length !== 3) {
    return { isStraight: false, high: 0 };
  }

  const normalStraight =
    uniqueRanks[0] + 1 === uniqueRanks[1] && uniqueRanks[1] + 1 === uniqueRanks[2];
  if (normalStraight) {
    return { isStraight: true, high: uniqueRanks[2] };
  }

  const isWheel = uniqueRanks[0] === 2 && uniqueRanks[1] === 3 && uniqueRanks[2] === 14;
  if (isWheel) {
    return { isStraight: true, high: 3 };
  }

  return { isStraight: false, high: 0 };
}

export function evaluateHand(cards) {
  const sorted = sortCards(cards);
  const rankCounts = getRankCounts(sorted);
  const countEntries = [...rankCounts.entries()].sort((left, right) => {
    if (right[1] !== left[1]) {
      return right[1] - left[1];
    }

    return right[0] - left[0];
  });

  const isFlush = new Set(sorted.map((card) => card.suit)).size === 1;
  const straightInfo = getStraightInfo(sorted);
  const isStraight = straightInfo.isStraight;

  let category = "highCard";
  let strength = 1;
  let tiebreak = sorted.map((card) => card.rank);

  if (isFlush && isStraight) {
    category = "straightFlush";
    strength = 6;
    tiebreak = [straightInfo.high];
  } else if (countEntries[0] && countEntries[0][1] === 3) {
    category = "trips";
    strength = 5;
    tiebreak = [countEntries[0][0]];
  } else if (isFlush) {
    category = "flush";
    strength = 4;
    tiebreak = sorted.map((card) => card.rank);
  } else if (isStraight) {
    category = "straight";
    strength = 3;
    tiebreak = [straightInfo.high];
  } else if (countEntries[0] && countEntries[0][1] === 2) {
    category = "pair";
    strength = 2;
    tiebreak = [countEntries[0][0], countEntries[1][0]];
  }

  return {
    category,
    categoryLabel: CATEGORY_LABELS[category],
    strength,
    tiebreak,
    sorted,
  };
}

export function compareHands(leftCards, rightCards) {
  const left = evaluateHand(leftCards);
  const right = evaluateHand(rightCards);

  if (left.strength !== right.strength) {
    return left.strength > right.strength ? 1 : -1;
  }

  const compareLength = Math.max(left.tiebreak.length, right.tiebreak.length);
  for (let index = 0; index < compareLength; index += 1) {
    const leftValue = left.tiebreak[index] ?? 0;
    const rightValue = right.tiebreak[index] ?? 0;
    if (leftValue !== rightValue) {
      return leftValue > rightValue ? 1 : -1;
    }
  }

  return 0;
}

export function handLabel(cards) {
  return sortCards(cards)
    .map((card) => card.label)
    .join(" ");
}

export function getSpecialReward(cards) {
  const hand = evaluateHand(cards);
  if (hand.category === "straightFlush") {
    return 200;
  }
  if (hand.category === "trips") {
    return 100;
  }
  return 0;
}

export function getSpecialRewardLabel(cards) {
  const reward = getSpecialReward(cards);
  if (reward === 200) {
    return "同花顺赏金";
  }
  if (reward === 100) {
    return "豹子赏金";
  }
  return "";
}
