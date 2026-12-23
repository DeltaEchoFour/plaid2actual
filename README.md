[![Build](https://github.com/OwlCaribou/plaid2actual/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/OwlCaribou/plaid2actual/actions/workflows/build.yml)
![Docker Pulls](https://img.shields.io/docker/pulls/owlcaribou/plaid2actual)

# plaid2actual

plaid2actual imports transactions from your bank accounts into [Actual Budget](https://actualbudget.org) using the [Plaid](https://plaid.com) API.

It is a revival of [youngcw/actualplaid](https://github.com/youngcw/actualplaid). That project was deprecated in 2024, when Plaid shut down its free "development" environment. Plaid now offers a free [Trial plan](https://plaid.com/docs/account/billing/) with real production data for up to 10 bank connections, which is plenty for personal use. plaid2actual is built for that plan, and works with paid plans too.

> [!WARNING]
> **This is beta software, developed for my own personal use.** It comes with no warranty and no guarantees of any kind: it is provided as is, it may have bugs, and it may change or break without notice. It handles your bank connections and writes to your budget, so use it at your own risk and back up your Actual budget first. See [Installation](#installation).

![The Banks page: linked bank logins, their accounts and how many Plaid connections are used](docs/screenshots/banks.png)

![The Account mapping page: which Actual account each bank account imports into, and from which date](docs/screenshots/account-mapping.png)

![The Sync & history page: schedule, import now and recent imports](docs/screenshots/sync-history.png)

## How It Works

plaid2actual is a small web app that runs in Docker. You set it up once in your browser, and it then imports on a schedule:

1. **Link**: log in to each of your banks with Plaid Link, then map each bank account to an account in Actual.
2. **Import**: every few hours (you choose how often), plaid2actual asks Plaid's [`/transactions/sync`](https://plaid.com/docs/api/products/transactions/#transactionssync) for everything that changed since the last run and applies it to Actual:
   - **New transactions** are imported, de-duplicated by Plaid's transaction ID, and run through your Actual rules.
   - A transaction's **notes** get the bank's own description of it (for example a Zelle memo or a check number), when the bank provides one. Notes already in Actual are never replaced, and **Re-import history** fills in the notes of earlier transactions that have none, back to each account's start date.
   - **Pending transactions are not imported.** A charge shows up in Actual only once it has posted, usually a day or a few days after the purchase, as a normal cleared transaction. Pending charges that an earlier version already put in Actual are kept up to date until they post (the Actual transaction is updated in place, so your category and notes are kept) or drop off.
   - **Modified** transactions are updated, and **removed** ones (e.g. a pending charge that dropped off) are deleted.
   - Each mapped account has a **start date**: imports skip new transactions dated before it, so history you already have in Actual isn't imported twice. It's suggested for you as the day after the account's newest transaction in Actual; leave it empty to get all the history Plaid has (up to 2 years).
   - Sync progress is only saved after Actual has synced, so a failed run is simply retried next time.
   - Transactions you've **reconciled** (locked) in Actual are never changed or deleted by an import.
   - A bank account mapped to an Actual account you closed or deleted is skipped (the bank's other accounts keep importing), and the import says so. Its transactions aren't imported while it's skipped. To get them:
     1. On **Account mapping**, set the closed or deleted account's row to **Not imported**, and choose the bank account on an open account's row. Its start date is filled in with the date of the closed account's newest bank transaction (manual entries, such as the transfer Actual adds when closing an account, don't count), so history you already have isn't copied again. For a deleted account, or a closed one without bank transactions, enter the date of the last transaction from that bank account you still have; a date is required.
     2. Save, then click **Re-import history** on the bank. Changing the mapping alone doesn't bring the missed transactions back.
     3. Delete any duplicates from that start date (it's included, so late transactions from that day aren't lost). A pending transaction left in the old account can be deleted once its posted version shows up in the new one; if it doesn't (it posted with a date before the start date), keep the pending one.

     Re-import history covers all of the bank's accounts: transactions you deleted from its other accounts can come back too.

## Prerequisites

- An Actual Budget server
- A [Plaid account](https://dashboard.plaid.com/signup) with API keys (Trial plan or higher for real banks)
- Docker (including Docker Compose)

## Installation

1. Download the [docker-compose.yml](https://github.com/OwlCaribou/plaid2actual/blob/main/docker-compose.yml) file. There's nothing to fill in.
2. Start it: `docker compose up -d`
3. Open http://localhost:3000 and **create your password**. There is only one account, and **there is no password reset**: the password is the only key to your saved credentials, so store it somewhere safe.
4. **Back up your Actual budget** before the first import: in Actual, Settings → **Export data**. If an import goes wrong (for example, it duplicates transactions you already had), you can restore the backup instead of cleaning up by hand.
5. In the app:
   1. **Plaid settings**: your Plaid client ID and your **Production** secret from [Developers → Keys](https://dashboard.plaid.com/developers/keys). plaid2actual always uses your real banks.
   2. **Actual settings**: your Actual server's URL (as reachable from the container, e.g. `http://actual_server:5006` on the same Docker network) and an [API key](#creating-an-actual-api-key), then pick the budget.
   3. **Banks**: link your banks.
   4. **Account mapping**: choose which Actual account each bank account imports into (create the accounts in Actual first), and check each one's start date: it's suggested as the day after the account's newest transaction in Actual, so history you already have isn't imported twice.

### Running it safely

- **plaid2actual speaks plain HTTP.** Your password and session cookie travel unencrypted unless you add HTTPS. Use it only on a network you trust, and **never expose port 3000 to the internet**.
- To reach it from outside your home, put an **HTTPS reverse proxy** (Caddy, Traefik, nginx…) in front of it. The proxy must send `X-Forwarded-Proto`, so the session cookie is marked `Secure`. If only the proxy on the same machine needs to reach it, publish the port as `"127.0.0.1:3000:3000"` in `docker-compose.yml`.
- **Anyone who can reach the port can lock you out.** After 5 wrong passwords in a row, logging in is refused for a while, for everyone. This is one more reason to keep the port private.
- Checking your password uses about 128 MiB of memory for a moment, on top of what the container otherwise needs. Don't set the container's memory limit below roughly 512 MiB.
- The example `docker-compose.yml` also drops all Linux capabilities except `DAC_OVERRIDE` (so it can write to a `./config` folder you created yourself, which isn't owned by root), forbids gaining new privileges and makes the container's filesystem read-only (only `/config` and `/tmp` are writable). The app runs as root inside the container because `/config` would otherwise need a manual `chown` on every existing install, so don't remove these restrictions.

### Creating an Actual API key

plaid2actual connects to Actual with an API key, not your server password, so it never sees the password you log in with, and you can revoke its access at any time.

1. In Actual, open your budget and go to **Settings → General → Security → API keys**.
2. Click **Add key**, give it a name such as `plaid2actual`, and choose **Create key**.
3. **Copy the key right away.** Actual shows it only once. If you lose it, create a new one.
4. Paste it into **Actual settings** in plaid2actual. It's stored encrypted, like your other credentials.

To change the server address, key or budget, edit **Actual settings**. A new address needs a key again (and the encryption password, if your budget has one), and after a new address or key you choose the budget again; imports are paused until you do. Choosing the same budget keeps your account mappings and import history, so nothing is imported twice. Choosing a different one clears the mappings.

To cut off plaid2actual, revoke the key in the same list. See Actual's [API documentation](https://actualbudget.org/docs/api/) for details.

If you don't see an **API keys** setting, update your Actual server.

### Importing history again

To bring a bank's history in again (for example after clearing transactions in Actual), click **Re-import history** on the bank in **Banks**. The next import fetches its transactions from each account's start date again. Your mappings stay, and no Plaid connection is used. Transactions still in the same Actual account aren't duplicated, since they're matched by their bank ID; missing ones come back, including ones you deleted on purpose. If a bank account now imports into a different Actual account, set its start date first, or its history is copied again. Back up your budget first here too.

`/config` holds your settings, linked banks and sync progress. Your Plaid and Actual credentials and bank access tokens are encrypted with a key that only your password can unlock; neither the password nor a hash of it is stored. plaid2actual also keeps no local copy of your budget: it downloads it for each import and deletes it afterwards, along with the Actual server's login token. So a copy of `/config` on its own is useless without the password.

**After plaid2actual restarts** (a container restart, an update, a reboot), scheduled imports wait until you log in once, because nothing else can unlock your credentials. Logging out doesn't pause them. You can [opt out of this wait](#keeping-imports-running-after-a-restart), with trade-offs.

### Keeping imports running after a restart

By default, a restart (an update, a reboot, a crash) pauses imports until you log in, because your password is the only thing that can unlock your saved credentials. You can turn that off, **at the cost of weaker protection**. Read the risks before you do.

**How it works.** You give the container a random *unlock key file*. When you turn the setting on, plaid2actual uses that file to store a second, sealed copy of its encryption key in `/config`. After a restart it opens that copy with the file and carries on importing. Changing anything (settings, linking or unlinking banks, mappings) still needs your password: only the scheduled imports skip the login. Your password is still never stored.

**Set it up**

1. Create the key file outside your `config` folder, readable only by you:

   ```sh
   mkdir -p secrets && chmod 700 secrets
   openssl rand -hex 32 > secrets/unlock_key
   chmod 600 secrets/unlock_key
   ```

2. Add the secret to `docker-compose.yml`, so the file is mounted at `/run/secrets/unlock_key`. Add `secrets:` under the service, and a second, top-level `secrets:` at the end of the file (it lines up with `services:`, not with the service). The finished file looks like this:

   ```yaml
   services:
     plaid2actual:
       image: owlcaribou/plaid2actual:latest
       # ...the rest of the service as before...
       secrets:
         - unlock_key

   secrets:
     unlock_key:
       file: ./secrets/unlock_key
   ```

   Then run `docker compose up -d`.
3. In the app, open **Sync & history → After a restart**, enter your password and click **Turn on**.

To turn it off, click **Turn off** there. That deletes the sealed copy, so the next restart waits for a login again. Deleting or changing the key file does the same in effect: imports then wait for a login, and the page says why.

**Risks**

- **Anyone who has both the key file and your `/config` folder can read your Plaid secret, your bank access tokens and your Actual API key.** Without this setting, a copy of `/config` alone is useless. With it, the key file is the only thing standing in the way.
- **Anyone who can run commands on the host or inside the container can read the key file**, and so can any bug or compromised dependency in the app that reads files. A stolen access token can read your bank transactions and balances, though it can't move money.
- **Your Plaid secret and Actual API key are usable too.** Anyone with them can use your Plaid account and read your budget.
- **A leaked key file can't be recalled.** Replacing the file doesn't help against someone who already has the old file *and* a copy of `/config` from before: together they open the encryption key, which doesn't change. If the file may have leaked, turn the setting off and delete it, then treat your credentials as exposed: create a new Plaid secret in the Plaid Dashboard and a new Actual API key and enter them in the app. A bank's access token can only be replaced through Plaid (its `/item/access_token/invalidate` endpoint).

**Best practices**

- **Keep the key file away from `/config`.** Don't put them in the same folder, the same backup, the same cloud-sync folder or the same git repository. Add `secrets/` to your backup exclusions and to `.gitignore`.
- **Make it random and long**: `openssl rand -hex 32`. plaid2actual refuses a file that isn't one word of at least 32 characters with a good mix of them. That only catches obvious mistakes such as a passphrase or a repeated character; it can't tell whether a string is truly random, so generate it with the command above. Never reuse your password or any other secret.
- **Restrict access**: `chmod 600` on the file, `chmod 700` on its folder, owned by the user who runs Docker. Don't give it to other containers.
- **Don't pass it as an environment variable.** Those show up in `docker inspect` and in process listings. A mounted secret file doesn't.
- **Protect the host.** Use full-disk encryption, and keep the machine and your Docker access limited to people you trust.
- **Back up `/config` and the key file separately**, in different places, and only if you need both.
- **Replace the file if it's ever copied somewhere it shouldn't be**, but see the risk above: that only protects you from anyone who doesn't also hold an older copy of `/config`. Rotating the file is hygiene, not a way to undo a leak.
- **Use the monitor.** The Uptime Kuma check below still tells you if imports stop for any reason.

If you can log in after a restart, leaving this off is the safer choice.

### Getting alerted when imports are waiting for a login

`GET /api/health` needs no login and answers **200** while imports can run and **503** while they're waiting for you to log in after a restart. When plaid2actual can't be reached at all, a monitor sees that as down too. In [Uptime Kuma](https://github.com/louislam/uptime-kuma), add an **HTTP(s)** monitor for `http://<your-host>:3000/api/health` (the default accepted status codes, 200-299, are right), and attach a notification such as email, Telegram or ntfy. Set the check interval to how long you can accept imports being stopped. It says only `ok` or `locked`. It doesn't report imports that fail for other reasons (a revoked key, a bank that needs a new login); those show on the Overview page.

## Parameters

| Environment Variable | Required | Description |
|----------------------|----------|-------------|
| `DEBUG`              | No       | Set to `1` for request logs and the Actual API's internal logging. |

Nothing is required; everything is set in the app.

## Plaid plans and connections

- Each bank login (a Plaid *Item*) uses one connection, however many accounts it has. On the Trial plan you can create 10, and **every Item ever created counts**: Plaid's docs say removing an Item with `/item/remove` does not let you create more.
- plaid2actual keeps count of every production connection it has created, including unlinked ones, and compares it to the plan chosen in Plaid settings (Trial, 10 connections, by default; or Full, unlimited). It warns when 2 or fewer are left, and again when none are. Connections created outside plaid2actual (e.g. with another app on the same Plaid account) aren't included; the [Plaid Dashboard](https://dashboard.plaid.com/) has the authoritative number.
- So log in to each bank only once. Before a new login uses a connection, plaid2actual compares it with the banks you've already linked (by bank, then account masks and names, as Plaid recommends) and refuses it if any account is already linked, or if it can't tell: for example when Plaid shares no account details, or an already linked bank's accounts haven't loaded yet (use **Refresh accounts** on it first). A refused login doesn't use a connection. A second login at the same bank with entirely different accounts (say, a partner's) is allowed.
- When a bank asks you to log in again, use **Relink**, not unlink and link again. Relinking keeps the same Item. Relink also lets you change which of the bank's accounts are shared.
- A bank account you start importing after its bank has already imported (for example one you just shared through Relink) only gets new transactions. For its earlier ones, use **Re-import history** on the bank; saving the mapping reminds you.
- Unlinking a bank asks you to confirm that it won't free up a connection. Only unlink banks you'll never use again.
- The balance check uses the balances from `/accounts/get`, which is free, rather than the per-request `/accounts/balance/get`, so they can lag by a few hours.

## OAuth banks

Many large US banks (Chase, US Bank, etc.) only connect via OAuth, which needs some setup in the Plaid Dashboard:

- Fill out your [Company Profile](https://dashboard.plaid.com/settings/company/profile) (as an individual is fine) and [App Branding](https://dashboard.plaid.com/settings/company/app-branding).
- Complete the security questionnaire if asked. Answering truthfully that this is for personal use, with you as the only person with access, has worked for others.
- Check the [OAuth institutions](https://dashboard.plaid.com/settings/compliance/us-oauth-institutions) page; some banks enable access immediately, others take a while.

Linking OAuth banks from a desktop browser on `http://localhost` works without a redirect URI. To use plaid2actual from another machine, put it behind HTTPS (e.g. a reverse proxy to port 3000) and open that address instead. Linking from a mobile browser also needs a redirect URI, set in Plaid settings and under [Allowed redirect URIs](https://dashboard.plaid.com/developers/api).

## Limitations

- **Back up your Actual budget before the first import and before re-importing history** (Actual: Settings → Export data). Transactions you already had in Actual from another source (entered by hand, a file import, Actual's own bank sync) can't always be recognized, so if a start date is wrong they can end up duplicated.
- Only posted transactions are imported, so a recent purchase can take a few days to appear, and it carries the date the bank posted it, which can be later than the purchase. Until then, the balance in Actual and in your bank's app can differ.
- The first import doesn't create a starting balance; add one manually in Actual and mark it cleared. The balance check only counts cleared transactions, and it helps you find the right number.
- Right after linking, Plaid may still be fetching history. If an import says so, wait a few minutes and try again.
- Investment accounts aren't supported (`/transactions/sync` doesn't cover them).
- There is one account and no password reset, and the password is the only way to decrypt your saved credentials. If you lose it, delete `/config/db.json` and set everything up again (linked banks are lost, and on the Trial plan linking them again uses new connections).
- plaid2actual remembers every account each bank login has ever shared, so one you stopped sharing (through Relink) can't be linked again as a new bank, and a joint account can't be linked through a second login once the first shared it. To import it, use Relink on the first bank to share it again; if it's really another login, unlink the first bank (which doesn't give its connection back).
- After a restart, imports are paused until you log in.

## License

plaid2actual is free software under the [GNU General Public License, version 3 only](LICENSE). Copyright (c) 2026 plaid2actual contributors.

It grew out of [youngcw/actualplaid](https://github.com/youngcw/actualplaid) by Luke Herrington and its contributors, which declared the MIT license. Their original work keeps its MIT terms, and the [NOTICE](NOTICE) file carries them. The Docker image includes both files.
