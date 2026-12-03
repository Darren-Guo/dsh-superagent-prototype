Ticket scope: implement the focused change the person asked for, in this workspace, within the release constraints below.
Prefer the smallest change that fully delivers the request.
Change only what the request and its context require; do not add unrelated features, refactors or cleanup.
Local, focused tickets may change a few hundred production lines internal to one module when the request requires it.
Break existing caller expectations, change module responsibilities or coordinate a redesign of multiple independent modules only for a larger request, and notice the person if that is what the request needs.
Non-production changes (examples, docs, tests, configuration, scripts, tooling, copy or packaging) may touch more if the deliverable itself requires it.
Grow the existing system; do not replace it.
Use the dependencies already present unless the request needs another, and confirm a new dependency is acceptable before adding it.
Never commit build output, caches, generated artifacts or local secrets.
Preserve explicit human constraints from the source.
Do not infer permission from silence or from an earlier unrelated approval; an authorization does not broaden itself.
A known security defect does not authorize security architecture work beyond the requested fix.
