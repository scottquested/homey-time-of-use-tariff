# Time-of-Use Tariff for Homey Pro

Homey Energy only takes one fixed electricity price, and its dynamic prices don't cover the UK. On Economy 7, an EV tariff or any other tariff with a cheaper night or off-peak rate, Homey's energy costs are wrong for much of the day.

This app keeps Homey Energy's fixed price at the rate that applies **right now**, from:

- **a meter device** that reports your current tariff, such as the smart meter device of the Glowmarkt (Bright / Hildebrand Glow) app, whose `tariff` value follows the day and night rates the meter knows about; or
- **a daily schedule** you enter yourself (e.g. 05:30 → 34.54p, 23:30 → 8p), optionally in GMT all year for Economy 7 meters that don't change with the clocks.

If both are set up, the schedule is used when the meter device hasn't updated for a while (90 minutes by default), and when the meter is late switching rate: if it still shows its old price 5 minutes (adjustable) after one of the schedule's times, the schedule's price is used until the meter changes. Once it does, the meter's price wins again, so a meter that knows about a price change you haven't entered still has the final say.

## Extra off-peak slots (Intelligent Octopus Go and similar)

On tariffs like Intelligent Octopus Go, the whole home also gets the off-peak rate while the car smart-charges outside the off-peak hours, in half-hour slots. The meter (and so apps like Bright) doesn't show these: the supplier re-rates those half-hours on the bill. Pick your EV charger in the settings and every half-hour in which it charges (not in boost mode) counts as off-peak, for the live price and the day's total, and the charger's own kWh (from Homey Energy) are costed at the cheap rate. Checked against an Octopus bill for one day: 0.7% apart. The app keeps a log of the charger's state changes in its status, so you can compare it with your bill.

## Daily cost totals

Homey Energy costs the whole current day at whatever price is set at the moment, and keeps each finished day at the price in force when it ended ([athombv/homey-web-api-issues#76](https://github.com/athombv/homey-web-api-issues/issues/76)). On a tariff with a night rate at midnight, that would cost every day entirely at the night rate. So from 3 minutes before midnight to 5 minutes after, the app sets the day's **real average price**: each hour's kWh from Homey's own report, at the rate that applied during that hour. Homey then saves the day with the right total. Daily, monthly and yearly totals come out right; the split between hours within a day doesn't. You can turn this off in the settings.

## Why it needs an API key

Homey doesn't let apps change energy settings: apps, even with full API access, and HomeyScript both get "Missing Scopes". The API key form in the Homey web app has no separate energy permission, so the app needs a key with the full **Homey** permission. The key is stored in the app's settings on your Homey and only used to read the meter device, read the current price and set the new one, through the Homey's own local API. The app itself requests no permissions.

## Setup

1. Install the app on your Homey Pro.
2. In the Homey web app go to **Settings → API Keys → New API Key**, name it (e.g. "Time-of-Use Tariff"), tick **Homey** and copy the key.
3. Open the app's settings, paste the key and press **Save**.
4. Pick your meter device and its tariff value, and/or enter your schedule. Save.

The status at the top shows the price in use and where it came from. The app checks every minute and only writes when the price should change.

## Flow cards

- **When** the electricity price changed (tokens: price, previous price, source)
- **And** the electricity price is / isn't below *x* p/kWh
- **Then** set the electricity price to *x* p/kWh (until the meter or schedule next changes)
- **Then** go back to the meter or schedule price

## Development

```sh
npm install -g homey
homey app validate --level publish
homey app run        # or: homey app install
```

The manifest is built with Homey Compose: edit `.homeycompose/`, not `app.json`.

## Licence

MIT
