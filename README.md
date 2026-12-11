# SlipDashboard (privacy fork)

Modified copy of **SlipDashboard v6.14.0** by [kohi.day](https://www.kohi.day/slip-dashboard/).
Licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) - same license as the original. Non-commercial use only.

## Changes from upstream
- Removed the announcement feed (it POSTed install_id, record_count, app version and OS to a Cloud Run server).
- Removed the remote update check / "copy update code" from kohi.day.
- Disabled the UpdateSlipDashboard shortcut button.
- Disabled the Google Form feedback (it could include slip text, merchant and amount).
- Disabled opening arbitrary URLs from the WebView bridge.

The only network request left is open.er-api.com (exchange rates, no personal data).

## Install
1. Install Scriptable, create a script named exactly `SlipDashboard`, paste `slip-dashboard/SlipDashboard.js`.
2. Install the SlipRecord, PickSlipToApp and NotifyRecord shortcuts from the upstream page. Do **not** install UpdateSlipDashboard.
3. Update only by pulling from this repo after reviewing the diff.

Upstream file SHA-256 (fetched 2026-12-11): `ED6CE67E49B2A08D677BBAC112F04DC6C4FCBCCEE4C5DD3DE94AF98D948E2220`
