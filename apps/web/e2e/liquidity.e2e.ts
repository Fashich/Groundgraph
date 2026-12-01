import { connectWallet, expect, mockBalance, mockConfig, mockSettle, test, tradableMarket, viewOnly, WALLET_ADDRESS } from './fixtures';

const panel = (page: import('@playwright/test').Page) => page.locator('[data-component="LiquidityPanel"]');

test.describe('liquidity', () => {
  test.beforeEach(async ({ wallet }) => {
    void wallet;
    await mockBalance(WALLET_ADDRESS, 5000);
  });

  test('add liquidity with a live quote, signed once, then withdraw after settlement', async ({ page, wallet }) => {
    const m = await tradableMarket();
    await connectWallet(page, `/markets/${m.id}`);
    const lp = panel(page);
    await expect(lp).toBeVisible();
    await expect(lp).toContainText(/earn a share of every trading fee/i);
    await lp.getByTestId('lp-open').click();
    await expect(lp.getByRole('note')).toContainText(/takes the other side of every trade/i);
    await lp.getByLabel('Liquidity amount in USDC').fill('200');
    // the quote fills the rows: LP tokens, pool share, the side sent back, fees already in the pool
    await expect(lp.getByTestId('lp-rows')).toContainText(/(ABOVE|BELOW)/, { timeout: 10_000 });
    await expect(lp.getByTestId('lp-rows')).not.toContainText('LP tokens–');
    await expect(lp.getByTestId('lp-cta')).toHaveText('Add $200.00 of liquidity');
    await lp.getByTestId('lp-cta').click();
    await expect(lp.getByText('Liquidity added')).toBeVisible({ timeout: 20_000 });
    expect(wallet.signedTx).toBe(1);

    // the holdings appear once the account refreshes
    await expect(lp.getByTestId('lp-holdings')).toContainText(/Pool share/, { timeout: 15_000 });
    const rows = await page.evaluate(async () => (await fetch('/api/me/lp', { credentials: 'include' })).json());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ marketId: m.id, deposited: '200000000', claimable: null });
    expect(BigInt(rows[0].lpTokens)).toBeGreaterThan(0n);

    await mockSettle(m.id, 'above');
    await page.reload();
    const withdraw = panel(page).getByTestId('lp-withdraw');
    await expect(withdraw).toBeVisible({ timeout: 15_000 });
    await expect(withdraw).toHaveText(/^Withdraw \$[\d,]+\.\d{2}$/);
    await withdraw.click();
    await expect(page.getByText(/USDC was returned to your wallet/i)).toBeVisible({ timeout: 20_000 });
    expect(wallet.signedTx).toBe(2);
  });

  test('a deposit is geofenced like a buy', async ({ page }) => {
    const m = await tradableMarket();
    await connectWallet(page, `/markets/${m.id}`);
    const lp = panel(page);
    await lp.getByTestId('lp-open').click();
    await lp.getByLabel('Liquidity amount in USDC').fill('0.5');
    await expect(lp.getByTestId('lp-cta')).toHaveText('Minimum deposit is 1 USDC');
    await expect(lp.getByTestId('lp-cta')).toBeDisabled();
    await lp.getByLabel('Liquidity amount in USDC').fill('20');
    await mockConfig({ geoBlockTx: true });
    await lp.getByTestId('lp-cta').click();
    await expect(lp.getByText(/not available in your region/i)).toBeVisible({ timeout: 15_000 });
  });

  test('a view-only session sees the panel but is asked to connect a signing wallet', async ({ page }) => {
    const m = await tradableMarket();
    await viewOnly(page, WALLET_ADDRESS, `/markets/${m.id}`);
    const lp = panel(page);
    await expect(lp).toBeVisible();
    await lp.getByTestId('lp-open').click();
    await expect(lp.getByTestId('lp-cta')).toHaveText(/View-only/);
  });
});
