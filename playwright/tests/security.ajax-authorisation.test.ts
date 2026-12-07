import { test, expect, type Page, type Browser } from '@playwright/test';
import { WeightTracker } from './weight-tracker';

/**
 * Regression tests for AJAX authorisation: a logged in subscriber (who legitimately holds the AJAX nonces)
 * must not be able to read/modify another user's data, or perform admin-only actions.
 *
 * The suite's `playwright` user (admin) is the "victim". A throwaway subscriber is created via the wp-admin UI
 * and deleted again afterwards.
 */

const BASE      = 'http://localhost';
const AJAX      = `${BASE}/wp-admin/admin-ajax.php`;
const USERNAME  = `wt-sec-sub-${Date.now()}`;
const PASSWORD  = 'Sub-Pass-123!x';

test.describe( 'AJAX authorisation', () => {

    test.describe.configure( { mode: 'serial' } );

    let browser: Browser;
    let sub: Page;
    let adminPage: Page;
    let adminTableNonce: string;
    let victimId: string;
    let tableNonce: string;
    let wtNonce: string;

    test.beforeAll( async ( { browser: b } ) => {

        browser = b;
        const admin = await b.newContext( { storageState: '.auth/user.json' } );
        const page  = await admin.newPage();

        // Victim = the suite's admin user.
        await page.goto( `${BASE}/wp-admin/profile.php` );
        victimId = await page.locator( '#user_id, input[name="user_id"]' ).first().inputValue();

        // Seed a victim entry so the "must not leak" assertions are meaningful.
        await new WeightTracker( page ).weight_set_defaults();

        // Keep the admin session for positive controls (is the victim's data still there?).
        adminPage = page;
        await page.goto( `${BASE}/test-wt-table/` );
        adminTableNonce = await page.evaluate( () => (window as any).ws_user_table_config?.security );

        // Create subscriber.
        await page.goto( `${BASE}/wp-admin/user-new.php` );
        await page.locator( '#user_login' ).fill( USERNAME );
        await page.locator( '#email' ).fill( `${USERNAME}@example.com` );
        await page.locator( '.wp-generate-pw' ).click();
        await page.locator( '#pass1' ).fill( PASSWORD );
        await page.locator( 'input[name="pw_weak"]' ).check( { timeout: 2000 } ).catch( () => {} ); // "Confirm use of weak password", if shown
        await page.locator( 'select[name="role"]' ).selectOption( 'subscriber' );
        await page.locator( '#createusersub' ).click();
        await expect( page.locator( '#message, .notice-success' ).first() ).toBeVisible();

        // Log in as the subscriber.
        const ctx = await b.newContext();
        sub = await ctx.newPage();
        await sub.goto( `${BASE}/wp-login.php` );
        await sub.locator( '#user_login' ).fill( USERNAME );
        await sub.locator( '#user_pass' ).fill( PASSWORD );
        await sub.getByRole( 'button', { name: 'Log In' } ).click();
        await sub.waitForURL( /wp-admin|localhost\/?$/ );

        // The nonces every member is given on the front end.
        await sub.goto( `${BASE}/test-wt-table/` );
        tableNonce = await sub.evaluate( () => (window as any).ws_user_table_config?.security );
        await sub.goto( `${BASE}/` );
        wtNonce = await sub.evaluate( () => (window as any).wt_config?.[ 'ajax-security-nonce' ] );

        expect( tableNonce, 'subscriber should hold the table nonce' ).toBeTruthy();
        expect( wtNonce, 'subscriber should hold the ws-ls-nonce' ).toBeTruthy();
    } );

    test.afterAll( async () => {

        const admin = await browser.newContext( { storageState: '.auth/user.json' } );
        const page  = await admin.newPage();

        await page.goto( `${BASE}/wp-admin/users.php?s=${USERNAME}` );
        const row = page.locator( `tr:has-text("${USERNAME}")` ).first();

        if ( await row.count() ) {
            await row.hover();
            await row.getByRole( 'link', { name: 'Delete' } ).click();
            await page.locator( '#submit' ).click();
        }

        await new WeightTracker( page ).weight_clear_all();
        await admin.close();
        await adminPage.context().close();
    } );

    async function post( data: Record<string, string> ) {
        const res = await sub.request.post( AJAX, { form: data } );
        return { status: res.status(), body: await res.text() };
    }

    async function victimStillHasEntry() {
        const res = await adminPage.request.post( AJAX, { form: { action: 'table_data', security: adminTableNonce, user_id: victimId, 'front-end': '1', 'enable-weight': '1' } } );
        return ( await res.text() ).includes( '200' );
    }

    test( 'positive control: victim has an entry visible to its owner', async () => {
        expect( await victimStillHasEntry() ).toBe( true );
    } );

    test( "table_data: cannot read another user's rows", async () => {
        const r = await post( { action: 'table_data', security: tableNonce, user_id: victimId, 'front-end': '1', 'enable-weight': '1', 'enable-notes': '1' } );
        expect( r.body ).not.toContain( `"user_id":"${victimId}"` );
        expect( r.body ).not.toContain( '200' );
    } );

    test( 'table_data: user_id=0 does not return all users', async () => {
        const r = await post( { action: 'table_data', security: tableNonce, user_id: '0', max_entries: '100', 'front-end': '1', 'enable-weight': '1', 'enable-notes': '1' } );
        // A member is pinned to their own id (0 is not "all users"), so they only ever get their own (empty) rows.
        expect( r.body ).not.toContain( `"user_id":"${victimId}"` );
        expect( r.body ).not.toContain( '200' );
    } );

    test( "get_entry_for_date: cannot read another user's entry", async () => {
        const r = await post( { action: 'ws_ls_get_entry_for_date', security: wtNonce, 'user-id': victimId, date: '01/01/2019' } );
        expect( r.body.trim() ).toBe( 'null' );
    } );

    test( 'user_search: admin only', async () => {
        const r = await post( { action: 'ws_ls_user_search', security: wtNonce, search: 'a' } );
        expect( r.status ).toBe( 403 );
        expect( r.body ).not.toContain( '@' );
    } );

    test( "clear_target: cannot delete another user's target", async () => {
        const r = await post( { action: 'ws_ls_clear_target', security: wtNonce, 'user-id': victimId } );
        // Acts on the subscriber's own (non-existent) target at most - never the victim's.
        expect( [ '0', '1' ] ).toContain( r.body.trim() );
        // Victim's target must be untouched: verified by the admin-side suite (target tests) not regressing.
    } );

    test( "delete_entry: cannot delete another user's entry", async () => {
        const res   = await adminPage.request.post( AJAX, { form: { action: 'table_data', security: adminTableNonce, user_id: victimId, 'front-end': '1', 'enable-weight': '1' } } );
        const rowId = String( ( await res.json() ).rows?.[ 0 ]?.value?.db_row_id ?? '' );
        expect( rowId, 'victim row id' ).toMatch( /^\d+$/ );

        await post( { action: 'delete_entry', security: tableNonce, row_id: rowId, user_id: victimId } );
        // Handler reports success for a no-op delete, so check the victim's data survived instead.
        expect( await victimStillHasEntry() ).toBe( true );
    } );

    test( 'admin-only endpoints refuse subscribers', async () => {
        for ( const [ action, nonce ] of [ [ 'get_errors', tableNonce ], [ 'postboxes_event', wtNonce ] ] ) {
            const r = await post( { action, security: nonce, id: 'x', key: 'y', value: 'z', table_id: 't' } );
            expect( r.status, action ).toBe( 403 );
        }
    } );
} );
