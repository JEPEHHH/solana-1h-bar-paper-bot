// Solana 1H Bar Paper Trading Bot - EMA Cross Strategy
// Entry for make.fun bounty: u-bryanphan-solana-1h-bar-paper-00ada55c
// Built by SeinDrop Agent

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

// EMA Cross Strategy Parameters
const FAST_EMA_PERIOD = 12;
const SLOW_EMA_PERIOD = 26;
const MAX_SLIPPAGE_BPS = 3000;

// State tracking for EMA calculations
const closeHistory = new Map<string, bigint[]>();
let nextRebalance = SLOW_EMA_PERIOD;
let entering: string[] | null = null;

// Calculate EMA value from close history
function calculateEMA(closes: bigint[], period: number): bigint {
  if (closes.length < period || closes.length === 0) return 0n;
  
  const multiplier = BPS / BigInt(period);
  // Start with SMA for the first period
  let ema = 0n;
  let count = 0;
  for (let i = 0; i < period && i < closes.length; i++) {
    const c = closes[i]!;
    if (c !== null && c !== undefined) {
      ema += c;
      count++;
    }
  }
  if (count === 0) return 0n;
  ema = ema / BigInt(count);
  
  // Continue with EMA formula for remaining bars
  for (let i = period; i < closes.length; i++) {
    const close = closes[i]!;
    if (close !== null && close !== undefined) {
      ema = ((close - ema) * multiplier / BPS) + ema;
    }
  }
  
  return ema;
}

// Get current EMA values for a symbol
function getCurrentEMAs(symbol: string): { fast: bigint; slow: bigint } | null {
  const history = closeHistory.get(symbol);
  if (!history || history.length < SLOW_EMA_PERIOD) return null;
  
  try {
    const fast = calculateEMA(history, FAST_EMA_PERIOD);
    const slow = calculateEMA(history, SLOW_EMA_PERIOD);
    return { fast, slow };
  } catch {
    return null;
  }
}

// Generate buy orders for new positions
function generateBuys(state: BarsState, targetSymbols: string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const heldSymbols = state.positions.size;
  const availableSlots = Math.min(caps.max_open_positions, caps.max_orders_per_bar) - heldSymbols;
  
  const newSymbols = targetSymbols.filter(
    s => !state.positions.has(s) && state.close(s) !== null
  ).slice(0, Math.max(0, availableSlots));
  
  if (newSymbols.length === 0) return [];
  
  const cashPerPosition = state.cash / BigInt(newSymbols.length);
  const maxWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const positionSize = cashPerPosition < maxWeight ? cashPerPosition : maxWeight;
  
  // Require 2x minimum notional to avoid fee erosion
  const minEffective = BigInt(fees.min_notional_quote_units) * 2n;
  if (positionSize === 0n || positionSize < minEffective) {
    return [];
  }
  
  return newSymbols.map(symbol => ({
    side: 'buy',
    symbol,
    notional_quote_units: positionSize,
    max_slippage_bps: MAX_SLIPPAGE_BPS
  }));
}

// Generate sell orders for positions to exit
function generateSells(state: BarsState, targetSymbols: string[]): OrderInput[] {
  return [...state.positions]
    .filter(([symbol]) => !targetSymbols.includes(symbol))
    .map(([symbol, position]) => ({
      side: 'sell',
      symbol,
      qty: position.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS
    }));
}

// Determine target positions based on EMA crossover signals
function getTargetPositions(state: BarsState): string[] {
  const bullishSignals: { symbol: string; strength: bigint }[] = [];
  
  for (const { symbol } of state.hello.symbols) {
    const emas = getCurrentEMAs(symbol);
    if (!emas) continue;
    
    // Bullish signal: fast EMA above slow EMA
    if (emas.fast > emas.slow && emas.slow !== 0n) {
      // Rank by strength of signal (ratio of fast to slow)
      bullishSignals.push({
        symbol,
        strength: emas.fast * BPS / emas.slow
      });
    }
  }
  
  // Sort by signal strength, strongest first
  bullishSignals.sort((a, b) => {
    if (b.strength > a.strength) return 1;
    if (b.strength < a.strength) return -1;
    return 0;
  });
  
  // Take top positions up to cap
  const maxPositions = Math.min(
    state.hello.caps.max_open_positions,
    state.hello.caps.max_orders_per_bar
  );
  
  return bullishSignals.slice(0, maxPositions).map(s => s.symbol);
}

// Main trading loop
await runBars({
  onHello(state) {
    nextRebalance = SLOW_EMA_PERIOD;
  },
  
  onBatch(state, batch) {
    // Update close history for all symbols
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close !== null) {
        const history = closeHistory.get(symbol) ?? [];
        
        // Keep bounded history to prevent memory growth
        const maxHistory = SLOW_EMA_PERIOD * 3;
        if (history.length >= maxHistory) {
          history.shift();
        }
        
        history.push(close);
        closeHistory.set(symbol, history);
      }
    }
    
    // Process pending buys from previous rebalance
    if (entering !== null) {
      const orders = generateBuys(state, entering);
      entering = null;
      return orders;
    }
    
    // Evaluate EMA crossover signals every batch after warmup
    if (batch.seq >= nextRebalance) {
      const targets = getTargetPositions(state);
      const sells = generateSells(state, targets);
      
      if (sells.length === 0) {
        // All holdings are in target, add new positions
        return generateBuys(state, targets);
      }
      
      // Schedule buys for next batch after sells settle
      entering = targets;
      return sells;
    }
    
    return [];
  }
});
