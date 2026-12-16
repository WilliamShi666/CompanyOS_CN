# Adding a service

## EU data residency: every new service starts in the EU

Kortix cloud keeps customer data in the EU: AWS `eu-central-1`, Supabase in
Frankfurt, Better Stack, PostHog and Langfuse in their EU regions. An account
can turn on the EU data boundary (`accounts.data_boundary = 'eu'`). The
boundary knows only the services written into
`apps/api/src/accounts/data-boundary.ts`. A new service that is not there
passes it without a refusal and without a line in its status. No test catches
that. This rule is the only check.

It applies when you add an external service, vendor, API host, SDK that sends
data out, or cloud region that receives customer data: prompts, messages,
files, workspace content, logs or analytics with personal data.

1. Use an EU region or an EU vendor. Recommend the EU option in the plan, also
   when the request names a non-EU one.
2. When no EU option exists, say so in the plan with the reason, and ask the
   user before you build. Repeat the reason in the PR body.
3. In the same PR, decide what the EU data boundary does with the new service,
   and write it into `data-boundary.ts`: refuse it while the switch is on, or
   keep it working and name it in the status. The **compliance** skill,
   section "EU data residency for a new service", has the steps.
4. A new vendor is also a subprocessor: the **compliance** skill, "Add a
   subprocessor".
