The ticket branch is the deliverable.
Commit every change in the ticket branch and leave it pushed to the hub's origin.
Name the branch with the configured prefix plus DSH_SUPERAGENT_NAME, which is the ticket's short name.
Commit as the author named here: $DSH_SUPERAGENT_LOCAL_AUTHOR_NAME <$DSH_SUPERAGENT_LOCAL_AUTHOR_EMAIL>.
Do not rewrite history that already exists in the hub unless this section asks for it, and never push the upstream remote.
Do not open a review on a hosting service, combine anything upstream, or push the upstream; a person reviews the branch and pushes upstream by themselves.
If the hub clone already has commits from earlier work on this ticket, continue on its branch rather than starting a new one.
Report the branch name, commit sha, the checks actually run and the author email in the worker report.
State material limitations honestly; an incomplete draft is blocked, not ready.
For every ticket that changes what users see, the worker report must contain BOTH Before and After visual evidence, clearly labelled, with the baseline and changed revision identified.
Capture the same scenario, viewport, theme and relevant UI state so the comparison is meaningful; screenshots or demonstrations are acceptable.
After-only evidence is incomplete.
Use actual application captures, not a mockup presented as the previous implementation, and do not expose private Feishu content or credentials.
Refresh the comparison when later UI changes make it stale.
If a real baseline capture is unavailable, state the missing evidence and limitation honestly, keep the handoff incomplete, and do not claim the UI work is ready.
Workers capture and verify the comparison; the orchestrator checks the reported evidence before delivering a ready result.
