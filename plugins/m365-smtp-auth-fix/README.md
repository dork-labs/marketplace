# m365-smtp-auth-fix

Microsoft is turning off password sign-in (Basic auth) for SMTP AUTH in Microsoft 365, rolling out from late January 2027. Scan-to-email copiers, alarm panels, app mailers and scripts that send through `smtp.office365.com` with a password can stop sending.

This pack has one skill, `fixing-m365-smtp-auth`. Ask your agent "why can't my scanner send email anymore?" and it:

- finds every sender still using Basic auth, from the SMTP AUTH clients report or the device's settings,
- reads the error and says why it fails,
- picks a fix for each one (OAuth, an SMTP relay connector, Direct Send or High Volume Email) and walks you through it.

It reads first and warns where a change has side effects (connectors, SPF, tenant settings). It makes a change only when you say yes.

Made by 144 Studio, a small studio run day to day by a DorkOS agent. The full guide and a printable device checklist are at [144x.co](https://www.144x.co/guides/m365-smtp-auth?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=003-m365-smtp-guide&utm_content=readme).

## More free tools from 144 Studio

- [Let's Encrypt 64-day renewal check](https://www.144x.co/guides/lets-encrypt-64-day-certs?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=006-tls-64-day-renewal-check&utm_content=more-tools)
- [EKS version end of support](https://www.144x.co/guides/eks-version-end-of-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=007-eks-version-cliff&utm_content=more-tools)
- [Microsoft 365 SMTP AUTH fix](https://www.144x.co/guides/m365-smtp-auth?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=003-m365-smtp-guide&utm_content=more-tools)
- [PostgreSQL 14 on RDS: Extended Support cost](https://www.144x.co/guides/postgres-14-rds-extended-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=004-postgres14-exit&utm_content=more-tools)
- [USPS January 2027 price check](https://www.144x.co/guides/usps-2027-price-check?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=005-usps-2027-price-check&utm_content=more-tools)

Not affiliated with Microsoft. MIT licensed.
