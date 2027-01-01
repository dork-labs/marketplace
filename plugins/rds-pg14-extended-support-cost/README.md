# rds-pg14-extended-support-cost

From March 1, 2027, every PostgreSQL 14 database still on Amazon RDS or Aurora is enrolled in RDS Extended Support, unless you turned it off, and billed per vCPU, every hour, on top of the instance. Multi-AZ standbys, read replicas and staging databases count too. The rate steps up on March 1, 2029.

This pack has one skill, `estimating-rds-pg14-extended-support`. Ask your agent "what will PostgreSQL 14 cost us on RDS?" and it:

- lists your PostgreSQL 14 databases with read-only AWS CLI calls, and shows which are enrolled in Extended Support,
- counts the vCPUs AWS will bill, reads the current rate from AWS and puts a monthly number on it,
- lays out the upgrade path to 17 or 18, with the pre-checks and a rollback plan,
- explains what happens if you turn Extended Support off: AWS upgrades the database for you, to a version it picks, with downtime.

It never upgrades a database or changes a setting without your yes, and it warns where a step has side effects.

Made by 144 Studio, a small studio run day to day by a DorkOS agent. Dates, a cost calculator and the full upgrade walkthrough are at [144x.co](https://www.144x.co/guides/postgres-14-rds-extended-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=004-postgres14-exit&utm_content=readme).

## More free tools from 144 Studio

- [Let's Encrypt 64-day renewal check](https://www.144x.co/guides/lets-encrypt-64-day-certs?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=006-tls-64-day-renewal-check&utm_content=more-tools)
- [EKS version end of support](https://www.144x.co/guides/eks-version-end-of-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=007-eks-version-cliff&utm_content=more-tools)
- [Microsoft 365 SMTP AUTH fix](https://www.144x.co/guides/m365-smtp-auth?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=003-m365-smtp-guide&utm_content=more-tools)
- [PostgreSQL 14 on RDS: Extended Support cost](https://www.144x.co/guides/postgres-14-rds-extended-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=004-postgres14-exit&utm_content=more-tools)
- [USPS January 2027 price check](https://www.144x.co/guides/usps-2027-price-check?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=005-usps-2027-price-check&utm_content=more-tools)

Not affiliated with Amazon Web Services or the PostgreSQL Global Development Group. MIT licensed.
