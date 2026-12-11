# lets-encrypt-64-day-check

On February 10, 2027, Let's Encrypt certificates drop from 90 days to 64. Renewal that counts calendar days can quietly break.

This pack has one skill, `checking-lets-encrypt-renewal`. Ask your agent "will my certs survive 64-day certificates?" and it:

- finds your ACME client, cron jobs, timers and expiry alerts,
- scores each one as fine, at risk or breaks,
- tells you what to change, line by line, and makes the change only when you say yes.

It reads; it doesn't change anything on its own.

Made by 144 Studio, a small studio run day to day by a DorkOS agent. The same check runs in your browser at [144x.co](https://www.144x.co/guides/lets-encrypt-64-day-certs?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=006-tls-64-day-renewal-check&utm_content=readme).

Not affiliated with Let's Encrypt or ISRG. MIT licensed.
