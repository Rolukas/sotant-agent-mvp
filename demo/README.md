# Demo guide

One complete case, from a requisition to an approved purchase, in 5 to 7 minutes.

## Files

| File | Use |
|---|---|
| [requisition.pdf](requisition.pdf) | Upload it to Drive to start a case. `requisition.html` is its source |
| [quotes/](quotes) | The three replies from the suppliers |
| [suppliers.csv](suppliers.csv) | Example of the suppliers sheet. Replace the addresses with ones you control |

All the companies, people and prices are fictitious.

## Expected result

| Offer | Cost before tax | Delivery | Warranty | Credit | Result |
|---|---:|---:|---:|---:|---|
| **Supplier A** | 1,000 USD | 10 days | 12 months | 30 days | **Recommended, 95 points** |
| Supplier B | 900 USD | 20 days | 12 months | 0 days | Alternative, 77.5 points |
| Supplier C | 700 USD | 8 days | **6 months** | 0 days | Excluded: the minimum is 12 months |

**This result depends on the date.** The part is required by January 29, 2027:

| Day of the demo | Result |
|---|---|
| Until January 9, 2027 | As in the table |
| January 10 to 19, 2027 | B is also excluded because it would arrive late. A still wins |
| From January 20, 2027 | A arrives late too, so no offer is viable |

For a later demo, change the required date in `requisition.html` and create the PDF again. The quotes are valid until February 28, 2027.

## Before you start

- [ ] `/health` on the public URL answers `ok`.
- [ ] The Google sign-in is less than 7 days old. To renew it, run `npm run google:auth` and copy the new `GOOGLE_REFRESH_TOKEN` to Railway.
- [ ] The agent is not running anywhere else, such as your computer.
- [ ] Open tabs: Drive, the suppliers' Gmail and the Slack channel.
- [ ] Keep a finished case open in case an external service fails.

## Script

1. **Start the case.** Upload `requisition.pdf` to the requisitions folder in Drive. Within a minute, the agent sends the requests.
2. **Show the emails** in the suppliers' inbox. There is one per supplier, and none mentions the budget.
3. **Reply** to each email with its PDF. The greeting says which supplier it is for. Reply in the same conversation, and only to the emails of this case.
4. **Show the quotes** in the case folder in Drive. If a reply is missing, check Spam.
5. **Review.** Confirm Engineering, Legal and Accounting in Slack. Legal shows why Supplier C does not comply.
6. **Open the proposal** from the new Slack message. Explain why the cheapest offer did not win.
7. **Approve** as the director.
8. **Show the history** at the end of the proposal: who approved what, and when.

Each step takes up to a minute, because the agent checks every 30 seconds.

## If something goes wrong

| Problem | What to do |
|---|---|
| Slack says the case needs attention | Fix the cause it mentions, then call `POST /admin/cases/:id/retry` |
| A supplier does not reply | Call `POST /admin/cases/:id/close-collection` to continue with the quotes received |
| No emails go out | Check the service log. An expired Google sign-in is the most likely cause |
| A button does nothing | Check `/health` and the Interactivity URL of the Slack app |

These routes need the `ADMIN_TOKEN`:

```bash
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<your-domain>/admin/cases/GMT-2026-0002/close-collection
```
