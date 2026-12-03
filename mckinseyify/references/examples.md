# McKinseyify Worked Examples

Reference examples showing how to apply the rules cleanly without inventing facts or adding fluff.

## 1. Status Update Rewrite (Prose / Slack / Memo)

**Before (bottom-up, singular "I", unformatted, non-parallel, even count):**

> Hi team, this week I spent a lot of time digging into the checkout drop-off logs and talking with support. I also ran a quick cohort query in Postgres. It turns out our mobile Safari users are hitting a timeout on the Apple Pay sheet after the SDK upgrade on Tuesday, which explains why conversion dipped from 4.2% to 3.1%. I think we should roll back the SDK today and also add a synthetic checkout check so this doesn't happen again.

**After (answer-first, collective "we", parallel, selective bolding, odd bullets, details in backup):**

> **We recommend rolling back the payments SDK today** to recover a 1.1 pp checkout conversion drop affecting mobile Safari users.
>
> - **Pinpointed the conversion drop:** Checkout conversion fell from 4.2% to 3.1% following Tuesday's SDK upgrade.
> - **Isolated the root cause:** Mobile Safari users hit a timeout on the Apple Pay sheet, confirmed across checkout logs and support tickets.
> - **Defined the remediation path:** Rolling back restores baseline conversion immediately; adding a synthetic checkout check prevents recurrence.
>
> **Backup**
> - Cohort query run in Postgres comparing pre- and post-Tuesday Safari sessions.

---

## 2. Executive Email (Client-First, Seniority-Ordered)

**To:** `[Client CEO]`; `[Client VP Product]`; `[Client Eng Lead]`; `[Internal Partner]`; `[Internal Engagement Manager]`
**Cc:** `[Client Product Manager]`; `[Internal Associate]`
**Subject:** Recommendation: Roll back payments SDK today to restore checkout conversion

Hi `[Client CEO]`, `[Client VP Product]`, and `[Client Eng Lead]`,

We recommend rolling back Tuesday's payments SDK upgrade today to recover a 1.1 pp drop in checkout conversion. Please confirm by 16:00 CET if we have approval to execute the rollback during the 17:00 window.

- **Quantified the revenue impact:** Checkout conversion dropped from 4.2% to 3.1% since Tuesday's release.
- **Confirmed the root cause:** Mobile Safari sessions are timing out on the Apple Pay sheet across both telemetry and support reports.
- **Prepared a two-step fix:** Rolling back today restores baseline conversion; adding a synthetic Safari checkout monitor prevents a repeat.

We have included the cohort breakdown and rollback runbook in the backup below.

Best regards,
`[Team / Sender]`

*Open items before sending:*
- Confirm exact names and descending seniority order for `To:` and `Cc:`.
- Confirm the 16:00 CET approval cutoff and 17:00 deployment window.
- Attach the cohort breakdown and rollback runbook before sending.

---

## 3. Dot-Dash Storyline (Presentation Outline)

Notice how **Slide 1 opens with shared truth** (agreed numbers), the **dots (`•`) read as a complete SCR narrative**, and the **dashes (`-`) carry only the minimum proof** for each dot.

```text
• Enterprise ARR grew 28% YoY to $42M, remaining our primary growth engine (Situation — shared board truth)
  - Reached $42M FY25 Enterprise ARR vs. $32.8M in FY24 (board-approved Q4 actuals)
  - Expanded Enterprise share to 68% of total company ARR
  - Delivered 82% of net new ARR across the last four quarters

• Net revenue retention slipped 9 pp over two quarters as mid-market onboarding stalled (Complication)
  - Declined from 118% NRR in Q2 to 109% in Q4
  - Observed 74% of churned accounts failing to finish integration within 30 days
  - Saw average time-to-first-value rise from 14 days to 37 days after self-serve rollout

• We can recover 6–8 pp of NRR within two quarters through three targeted onboarding changes (Resolution)
  - Assign guided implementation to all accounts above $25k ACV
  - Automate the top three CRM connectors driving 61% of setup delays
  - Gate account handoff on a verified 14-day activation milestone
```

**Backup slides**
- Document NRR cohort attribution and churn-tagging methodology
- Detail connector delay distribution across all 11 integrations
- Size resourcing and cost for guided implementation pods

---

## 4. Hypothesis-First Project Framing (Pre-Work Storylining)

**Governing hypothesis:** Cutting API p95 latency below 150ms will increase paid conversion by at least 8% on high-intent pricing and checkout flows.

- **Latency concentrates in three endpoints:** Checkout quote, tax calculation, and entitlement check account for >70% of p95 latency.
  - *Proof / kill test:* Pull 14-day APM trace breakdown by endpoint; drop endpoints below 10% share.
- **Slow sessions convert materially worse:** Users experiencing >400ms responses convert at least 10% lower than users under 150ms, controlling for device and geography.
  - *Proof / kill test:* Run stratified conversion regression on the last 30 days of sessions; if effect <3%, stop and pivot the initiative.
- **Targeted fixes ship in one sprint:** Removing N+1 entitlement queries and caching tax rules eliminates >60% of excess latency without re-architecture.
  - *Proof / kill test:* Benchmark proposed fixes in staging against production trace replay.
