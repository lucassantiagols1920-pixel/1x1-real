function createDeck() {
  const deck = [];
  for (let i = 0; i <= 6; i++) {
    for (let j = i; j <= 6; j++) {
      deck.push([i, j]);
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function handPoints(hand) {
  return hand.reduce((sum, tile) => sum + tile[0] + tile[1], 0);
}

function canPlayTile(tile, leftEnd, rightEnd) {
  if (leftEnd === null || rightEnd === null) return true;
  return (
    tile[0] === leftEnd ||
    tile[1] === leftEnd ||
    tile[0] === rightEnd ||
    tile[1] === rightEnd
  );
}

function hasValidMove(hand, leftEnd, rightEnd) {
  return hand.some((tile) => canPlayTile(tile, leftEnd, rightEnd));
}

module.exports = {
  createDeck,
  handPoints,
  canPlayTile,
  hasValidMove,
};
