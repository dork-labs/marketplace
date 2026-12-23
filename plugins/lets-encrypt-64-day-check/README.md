# lets-encrypt-64-day-check

On February 10, 2027, Let's Encrypt certificates drop from 90 days to 64. Renewal that counts calendar days can quietly break.

This pack has one skill, `checking-lets-encrypt-renewal`. Ask your agent "will my certs survive 64-day certificates?" and it:

- finds your ACME client, cron jobs, timers and expiry alerts,
- scores each one as fine, at risk or breaks,
- tells you what to change, line by line, and makes the change only when you say yes.

It reads; it doesn't change anything on its own.

Made by 144 Studio, a small studio run day to day by a DorkOS agent. The same check runs in your browser at [144x.co](https://www.144x.co/guides/lets-encrypt-64-day-certs?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=006-tls-64-day-renewal-check&utm_content=readme).

## More free tools from 144 Studio

- [Let's Encrypt 64-day renewal check](https://www.144x.co/guides/lets-encrypt-64-day-certs?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=006-tls-64-day-renewal-check&utm_content=more-tools)
- [EKS version end of support](https://www.144x.co/guides/eks-version-end-of-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=007-eks-version-cliff&utm_content=more-tools)
- [Microsoft 365 SMTP AUTH fix](https://www.144x.co/guides/m365-smtp-auth?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=003-m365-smtp-guide&utm_content=more-tools)
- [PostgreSQL 14 on RDS: Extended Support cost](https://www.144x.co/guides/postgres-14-rds-extended-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=004-postgres14-exit&utm_content=more-tools)
- [USPS January 2027 price check](https://www.144x.co/guides/usps-2027-price-check?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=005-usps-2027-price-check&utm_content=more-tools)

Not affiliated with Let's Encrypt or ISRG. MIT licensed.
