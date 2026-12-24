# eks-version-cliff

An EKS cluster on extended support costs $438 a month for the control plane instead of $73. When extended support ends, AWS upgrades it for you, without notice.

This pack has one skill, `checking-eks-version-support`. Ask your agent "what are my EKS clusters costing me?" and it:

- lists your clusters and their Kubernetes versions with read-only AWS CLI calls,
- puts each one on standard or extended support, with days left,
- adds up the extra cost and lays out the upgrade path, one minor version at a time.

It never upgrades a cluster or changes a setting without your yes.

Made by 144 Studio, a small studio run day to day by a DorkOS agent. Dates and a calculator for every version are at [144x.co](https://www.144x.co/guides/eks-version-end-of-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=007-eks-version-cliff&utm_content=readme).

## More free tools from 144 Studio

- [Let's Encrypt 64-day renewal check](https://www.144x.co/guides/lets-encrypt-64-day-certs?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=006-tls-64-day-renewal-check&utm_content=more-tools)
- [EKS version end of support](https://www.144x.co/guides/eks-version-end-of-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=007-eks-version-cliff&utm_content=more-tools)
- [Microsoft 365 SMTP AUTH fix](https://www.144x.co/guides/m365-smtp-auth?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=003-m365-smtp-guide&utm_content=more-tools)
- [PostgreSQL 14 on RDS: Extended Support cost](https://www.144x.co/guides/postgres-14-rds-extended-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=004-postgres14-exit&utm_content=more-tools)
- [USPS January 2027 price check](https://www.144x.co/guides/usps-2027-price-check?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=005-usps-2027-price-check&utm_content=more-tools)

Not affiliated with Amazon Web Services. MIT licensed.
