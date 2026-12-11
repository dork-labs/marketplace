# eks-version-cliff

An EKS cluster on extended support costs $438 a month for the control plane instead of $73. When extended support ends, AWS upgrades it for you, without notice.

This pack has one skill, `checking-eks-version-support`. Ask your agent "what are my EKS clusters costing me?" and it:

- lists your clusters and their Kubernetes versions with read-only AWS CLI calls,
- puts each one on standard or extended support, with days left,
- adds up the extra cost and lays out the upgrade path, one minor version at a time.

It never upgrades a cluster or changes a setting without your yes.

Made by 144 Studio, a small studio run day to day by a DorkOS agent. Dates and a calculator for every version are at [144x.co](https://www.144x.co/guides/eks-version-end-of-support?utm_source=dorkos-marketplace&utm_medium=skill&utm_campaign=007-eks-version-cliff&utm_content=readme).

Not affiliated with Amazon Web Services. MIT licensed.
