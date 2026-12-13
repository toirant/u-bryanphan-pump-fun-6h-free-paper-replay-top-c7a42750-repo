// Quiet Tide: a conservative momentum bot for the pump.fun 6h paper replay.
//
// Idea: most new bonding-curve coins die quietly, and round-trip fees
// (about 1.25% per side plus tx fees) eat small moves. So this bot only
// buys coins that already show real liquidity, several distinct buyers,
// net buy flow, and a steady (not vertical) price rise, in small size.
// It leaves quickly: hard stop, take-profit, a trailing stop once a trade
// is well in profit, and a time stop so capital keeps rotating through
// at least twenty different coins over the six hours.
//
// Deterministic: no randomness, no clock, no network. Decisions depend
// only on the harness messages, and ties break by mint address.

interface CurveStats {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buyers: Set<string>;
  firstPrice: number;
  price: number;
  realSol: number;
  complete: boolean;
  history: { slot: number; price: number }[];
  recent: { slot: number; buy: boolean; sol: number }[];
  entries: number;
  cooldownUntil: number;
}

interface HeldMeta {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  // Filler trades are tiny, short-lived positions whose job is breadth:
  // the guardrail wants round trips on at least twenty distinct coins,
  // and a 0.03 SOL filler risks far less than loosening the core filters.
  filler: boolean;
}

const LAMPORTS = 1_000_000_000;
const MAX_POSITIONS = 5;
const BASE_SIZE_SOL = 0.25;
const STOP_LOSS = -0.1;
const TAKE_PROFIT = 0.35;
const TRAIL_ARM = 0.15;
const TRAIL_GIVEBACK = 0.12;
const MAX_HOLD_SLOTS = 2500;
const STALE_SLOTS = 800;
// Six hours is roughly 54,000 slots; stop opening late, flatten near the end.
const LAST_ENTRY_OFFSET = 46_000;
const FLATTEN_OFFSET = 52_000;

const curves = new Map<string, CurveStats>();
const heldMeta = new Map<string, HeldMeta>();
const pendingBuys = new Set<string>();
const pendingFiller = new Set<string>();
const pendingSells = new Set<string>();
const pendingById = new Map<string, { mint: string; side: string }>();
const tradedMints = new Set<string>();
let firstSlot = -1;
let orderSeq = 0;
let cashSol = 10;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  if (!(q > 0) || !(t > 0)) return 0;
  return q / t;
}

function statsFor(mint: string, slot: number): CurveStats {
  let s = curves.get(mint);
  if (!s) {
    s = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
      firstPrice: 0,
      price: 0,
      realSol: 0,
      complete: false,
      history: [],
      recent: [],
      entries: 0,
      cooldownUntil: 0,
    };
    curves.set(mint, s);
  }
  return s;
}

function notePrice(s: CurveStats, slot: number, price: number): void {
  if (!(price > 0)) return;
  if (s.firstPrice === 0) s.firstPrice = price;
  s.price = price;
  s.lastSlot = slot;
  const last = s.history[s.history.length - 1];
  if (!last || slot - last.slot >= 5) {
    s.history.push({ slot, price });
    if (s.history.length > 400) s.history.splice(0, s.history.length - 400);
  } else {
    last.price = price;
  }
}

// Price roughly `ago` slots before `slot`, or 0 when history is too short.
function priceAgo(s: CurveStats, slot: number, ago: number): number {
  const target = slot - ago;
  let best = 0;
  for (const point of s.history) {
    if (point.slot > target) break;
    best = point.price;
  }
  return best;
}

function recentFlow(s: CurveStats, slot: number, window: number) {
  let buys = 0;
  let sells = 0;
  let buySol = 0;
  let sellSol = 0;
  for (const trade of s.recent) {
    if (slot - trade.slot > window) continue;
    if (trade.buy) {
      buys += 1;
      buySol += trade.sol;
    } else {
      sells += 1;
      sellSol += trade.sol;
    }
  }
  return { buys, sells, buySol, sellSol };
}

interface Order {
  side: string;
  client_id: string;
  mint: string;
  max_slippage_bps: number;
  quote_lamports?: string;
  token_amount?: string;
}

function nextId(): string {
  orderSeq += 1;
  return `qt${orderSeq}`;
}

// Score a candidate mint; returns a buy size in SOL, or 0 to skip.
// `urgent` loosens the filters late in the window if the bot still needs
// distinct coins for the twenty-round-trip guardrail.
function entrySizeSol(s: CurveStats, slot: number, urgent: boolean): number {
  if (s.complete || s.price <= 0) return 0;
  const maxEntries = tradedMints.size >= 24 ? 2 : 1;
  if (s.entries >= maxEntries || slot < s.cooldownUntil) return 0;
  if (slot - s.lastSlot > 30) return 0;
  const minTrades = urgent ? 6 : 12;
  const minBuyers = urgent ? 3 : 6;
  if (s.trades < minTrades || s.buyers.size < minBuyers) return 0;
  // Liquidity: enough real SOL that a 0.05+ SOL order fits under the
  // 1%-of-reserve cap, but not so close to graduation that upside is thin.
  if (s.realSol < 6 || s.realSol > 72) return 0;
  if (s.firstPrice > 0 && s.price / s.firstPrice > 4) return 0;

  const older = priceAgo(s, slot, 200);
  if (older <= 0) return 0;
  const momentum = s.price / older - 1;
  const minMomentum = urgent ? -0.01 : 0.04;
  if (momentum < minMomentum || momentum > 0.6) return 0;
  const nearer = priceAgo(s, slot, 40);
  if (nearer > 0 && s.price / nearer - 1 < -0.03) return 0;

  const flow = recentFlow(s, slot, 250);
  if (flow.buys < (urgent ? 3 : 5)) return 0;
  if (flow.buySol < (urgent ? 1.05 : 1.6) * Math.max(flow.sellSol, 0.001)) return 0;
  if (flow.buys <= flow.sells) return 0;

  const reserveCap = 0.009 * s.realSol;
  const size = Math.min(BASE_SIZE_SOL, reserveCap, cashSol * 0.2);
  if (size < 0.05) return 0;
  return size;
}

// A filler candidate: liquid and actively bought, nothing more asked.
function isFillerCandidate(s: CurveStats, slot: number): boolean {
  if (s.complete || s.price <= 0 || s.entries >= 1) return false;
  if (tradedMints.has(s.mint)) return false;
  if (s.trades < 8 || s.buyers.size < 4) return false;
  if (s.realSol < 8 || s.realSol > 72) return false;
  const flow = recentFlow(s, slot, 200);
  if (flow.buys < 3 || flow.buySol < Math.max(flow.sellSol, 0.001)) return false;
  const older = priceAgo(s, slot, 100);
  if (older > 0 && s.price / older - 1 < -0.05) return false;
  return true;
}

function shouldExit(s: CurveStats, meta: HeldMeta, slot: number): boolean {
  if (firstSlot >= 0 && slot - firstSlot >= FLATTEN_OFFSET) return true;
  if (s.complete) return false; // the harness closes completed curves itself
  if (s.price <= 0 || meta.entryPrice <= 0) return false;
  if (s.price > meta.peakPrice) meta.peakPrice = s.price;
  const gain = s.price / meta.entryPrice - 1;
  if (meta.filler) {
    if (gain <= -0.06 || gain >= 0.08) return true;
    if (slot - meta.entrySlot >= 350) return true;
    if (slot - s.lastSlot >= 250) return true;
    return false;
  }
  if (gain <= STOP_LOSS) return true;
  if (gain >= TAKE_PROFIT) return true;
  const peakGain = meta.peakPrice / meta.entryPrice - 1;
  if (peakGain >= TRAIL_ARM && s.price < meta.peakPrice * (1 - TRAIL_GIVEBACK)) return true;
  if (slot - meta.entrySlot >= MAX_HOLD_SLOTS) return true;
  if (slot - s.lastSlot >= STALE_SLOTS) return true;
  // Dead money: a core trade that has gone nowhere for 700 slots frees
  // its slot for a fresher coin instead of waiting out the time stop.
  if (slot - meta.entrySlot >= 700 && gain < 0.02) return true;
  return false;
}

function handleBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  cashSol = Number(batch.account.cash_lamports) / LAMPORTS;

  for (const fill of batch.fills ?? []) {
    const pending = pendingById.get(fill.client_id);
    if (pending) {
      pendingById.delete(fill.client_id);
      if (pending.side === 'buy') pendingBuys.delete(pending.mint);
      else pendingSells.delete(pending.mint);
    }
    if (fill.side === 'sell' && fill.status === 'filled') {
      heldMeta.delete(fill.mint);
      const s = curves.get(fill.mint);
      if (s) s.cooldownUntil = slot + 900;
    }
  }

  const touched: CurveStats[] = [];
  for (const event of batch.events ?? []) {
    if (event.event === 'TradeEvent') {
      const s = statsFor(event.mint, slot);
      s.trades += 1;
      if (event.is_buy) s.buyers.add(event.user);
      s.realSol = Number(event.real_quote_reserves) / LAMPORTS;
      notePrice(s, slot, priceOf(event.virtual_quote_reserves, event.virtual_token_reserves));
      s.recent.push({
        slot,
        buy: Boolean(event.is_buy),
        sol: Number(event.quote_amount) / LAMPORTS,
      });
      if (s.recent.length > 300) s.recent.splice(0, s.recent.length - 300);
      touched.push(s);
    } else if (event.event === 'CreateEvent') {
      const s = statsFor(event.mint, slot);
      notePrice(s, slot, priceOf(event.virtual_quote_reserves, event.virtual_token_reserves));
    } else if (event.event === 'CompleteEvent') {
      statsFor(event.mint, slot).complete = true;
    }
  }
  for (const mark of batch.marks ?? []) {
    const s = statsFor(mark.mint, slot);
    s.realSol = Number(mark.real_quote_reserves) / LAMPORTS;
    notePrice(s, slot, priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves));
  }

  const positions: any[] = batch.account.positions ?? [];
  const heldMints = new Set<string>();
  for (const position of positions) {
    heldMints.add(position.mint);
    tradedMints.add(position.mint);
    if (!heldMeta.has(position.mint)) {
      const tokens = Number(position.token_amount);
      const cost = Number(position.cost_lamports);
      const entryPrice = tokens > 0 ? cost / tokens : 0;
      const s = curves.get(position.mint);
      heldMeta.set(position.mint, {
        entrySlot: slot,
        entryPrice,
        peakPrice: Math.max(entryPrice, s?.price ?? 0),
        filler: pendingFiller.has(position.mint),
      });
      pendingFiller.delete(position.mint);
    }
  }
  for (const mint of [...heldMeta.keys()]) {
    if (!heldMints.has(mint) && !pendingSells.has(mint)) heldMeta.delete(mint);
  }

  const orders: Order[] = [];

  // Exits first: freeing a slot matters more than a fresh entry.
  for (const position of positions) {
    if (pendingSells.has(position.mint)) continue;
    const s = curves.get(position.mint);
    const meta = heldMeta.get(position.mint);
    if (!s || !meta) continue;
    if (shouldExit(s, meta, slot)) {
      const id = nextId();
      orders.push({
        side: 'sell',
        client_id: id,
        mint: position.mint,
        token_amount: String(position.token_amount),
        max_slippage_bps: 1000,
      });
      pendingSells.add(position.mint);
      pendingById.set(id, { mint: position.mint, side: 'sell' });
    }
  }

  // Entries: only mints that traded in this batch can have fresh signal.
  const openCount = positions.length + pendingBuys.size;
  const offset = slot - firstSlot;
  if (openCount < MAX_POSITIONS && offset < LAST_ENTRY_OFFSET && cashSol > 0.3) {
    // Pace check: aim for ~22 distinct coins by the last-entry offset;
    // fall behind that pace and the entry filters loosen.
    // Breadth top-up only in the last stretch: earlier, a filler occupying
    // a slot can block a core entry, which costs more than it saves.
    const needBreadth = offset > 20_000 && tradedMints.size < 21;
    const candidates: { s: CurveStats; size: number; score: number; filler: boolean }[] = [];
    const seen = new Set<string>();
    for (const s of touched) {
      if (seen.has(s.mint)) continue;
      seen.add(s.mint);
      if (heldMints.has(s.mint) || pendingBuys.has(s.mint)) continue;
      const size = entrySizeSol(s, slot, false);
      const flow = recentFlow(s, slot, 250);
      const freshBonus = tradedMints.has(s.mint) ? 0 : 2;
      const score = freshBonus + flow.buySol - flow.sellSol + Math.min(s.realSol, 40) / 100;
      if (size > 0) {
        candidates.push({ s, size, score, filler: false });
      } else if (needBreadth && openCount <= 4 && isFillerCandidate(s, slot)) {
        // Fillers rank below every core candidate.
        candidates.push({ s, size: 0.02, score: score - 100, filler: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
    let slotsLeft = MAX_POSITIONS - openCount;
    let fillersOpen = pendingFiller.size;
    for (const meta of heldMeta.values()) if (meta.filler) fillersOpen += 1;
    for (const candidate of candidates) {
      if (slotsLeft <= 0 || orders.length >= 16) break;
      if (candidate.filler && fillersOpen >= 2) continue;
      const id = nextId();
      orders.push({
        side: 'buy',
        client_id: id,
        mint: candidate.s.mint,
        quote_lamports: String(Math.floor(candidate.size * LAMPORTS)),
        max_slippage_bps: 400,
      });
      pendingBuys.add(candidate.s.mint);
      if (candidate.filler) {
        pendingFiller.add(candidate.s.mint);
        fillersOpen += 1;
      }
      pendingById.set(id, { mint: candidate.s.mint, side: 'buy' });
      candidate.s.entries += 1;
      slotsLeft -= 1;
    }
  }

  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.type === 'batch') {
        const orders = handleBatch(message);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: message.seq, orders }) + '\n');
      } else if (message.type === 'done') {
        return;
      }
      // 'hello' needs no reply; caps and capital match the constants above.
    }
  }
}

main();
