import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { type ZodTypeProvider } from 'fastify-type-provider-zod';
import { assertNotGeoBlocked, assertNotSanctioned, requireSignWithTos, type SessionCtx } from '../auth/session';
import type { AppContext } from '../context';
import { walletKey } from '../ratelimit';
import {
  BuildAddLiquiditySchema,
  BuildBuySellSchema,
  BuildCreateSchema,
  BuildMergeSchema,
  BuildRedeemSchema,
  BuildRemoveLiquiditySchema,
  UnsignedTxSchema,
} from '../schemas';
import { buildAddLiquidity, buildBuy, buildCreate, buildMerge, buildRedeem, buildRemoveLiquidity, buildSell } from '../services/txbuild';

/**
 * Transaction builders. Every route requires a SIGN session whose wallet accepted the current Terms version.
 * Buy, create and add-liquidity put money into a market: they are also geofenced and pass through the responsible-trading
 * gate inside the builders. Sell, merge, redeem and remove-liquidity are never blocked by a break, a daily limit, a stale oracle or the geofence, so users can always exit.
 * Every route refuses a wallet on the OFAC SDN list (sanctioned), exits included: a listed person's property is blocked.
 */
export const txRoutes = (ctx: AppContext): FastifyPluginAsync => async (instance) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const limit = { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: walletKey } };
  const schema = <B extends object>(body: B) => ({ tags: ['tx'], body, response: { 200: UnsignedTxSchema } }) as const;

  const gate = async (req: FastifyRequest, opts: { geo: boolean }): Promise<SessionCtx> => {
    const s = await requireSignWithTos(ctx, req);
    // the session lookup already drops sessions of listed wallets; this also covers a wallet listed mid-request
    await assertNotSanctioned(ctx, s.wallet);
    if (opts.geo) assertNotGeoBlocked(ctx, req);
    return s;
  };

  app.post('/tx/buy', { config: limit, schema: schema(BuildBuySellSchema) }, async (req) => buildBuy(ctx, await gate(req, { geo: true }), req.body));
  app.post('/tx/sell', { config: limit, schema: schema(BuildBuySellSchema) }, async (req) => buildSell(ctx, await gate(req, { geo: false }), req.body));
  app.post('/tx/merge', { config: limit, schema: schema(BuildMergeSchema) }, async (req) => buildMerge(ctx, await gate(req, { geo: false }), req.body));
  app.post('/tx/redeem', { config: limit, schema: schema(BuildRedeemSchema) }, async (req) => buildRedeem(ctx, await gate(req, { geo: false }), req.body));
  app.post('/tx/add-liquidity', { config: limit, schema: schema(BuildAddLiquiditySchema) }, async (req) => buildAddLiquidity(ctx, await gate(req, { geo: true }), req.body));
  app.post('/tx/remove-liquidity', { config: limit, schema: schema(BuildRemoveLiquiditySchema) }, async (req) =>
    buildRemoveLiquidity(ctx, await gate(req, { geo: false }), req.body),
  );
  app.post('/tx/create', { config: limit, schema: schema(BuildCreateSchema) }, async (req) => buildCreate(ctx, await gate(req, { geo: true }), req.body));
};
