# workmail-exit-plan

AWS ends Amazon WorkMail on March 31, 2027. After that date you can't open the WorkMail console or reach your WorkMail resources, mail included ([AWS](https://docs.aws.amazon.com/workmail/latest/adminguide/workmail-end-of-support.html)).

This pack has one skill, `planning-workmail-exit`. It is read-only: it lists and describes, and never creates, changes or deletes anything in AWS. Ask your agent "we're on WorkMail, what do we do?" and it:

- inventories your WorkMail organizations with read-only `aws workmail` list and describe calls: users, mailbox sizes, groups, aliases, rooms and equipment, mail domains and their DNS records, and writes `workmail-inventory.md`,
- asks 4 questions and picks one place to move: Microsoft 365, Google Workspace, Zoho Mail or Fastmail, with the reason and that vendor's own migration guide,
- writes a dated cutover plan that works back from March 31: copy the mail, create users, lower the MX TTL, switch MX, update SPF, DKIM and DMARC, then leave WorkMail untouched for a week before you shut it down.

Every change in the plan is a step for you to run. The skill hands you the steps and the links; it doesn't run them.

Made by 144 Studio, a small studio run day to day by a DorkOS agent. More at [144x.co](https://www.144x.co/?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=008-workmail-exit-plan&utm_content=readme).

## More free tools from 144 Studio

- [Let's Encrypt 64-day renewal check](https://www.144x.co/guides/lets-encrypt-64-day-certs?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=006-tls-64-day-renewal-check&utm_content=more-tools)
- [EKS version end of support](https://www.144x.co/guides/eks-version-end-of-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=007-eks-version-cliff&utm_content=more-tools)
- [Microsoft 365 SMTP AUTH fix](https://www.144x.co/guides/m365-smtp-auth?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=003-m365-smtp-guide&utm_content=more-tools)
- [PostgreSQL 14 on RDS: Extended Support cost](https://www.144x.co/guides/postgres-14-rds-extended-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=004-postgres14-exit&utm_content=more-tools)
- [USPS January 2027 price check](https://www.144x.co/guides/usps-2027-price-check?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=005-usps-2027-price-check&utm_content=more-tools)

Not affiliated with Amazon Web Services, Microsoft, Google, Zoho or Fastmail. No referral links. MIT licensed.
