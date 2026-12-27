# MCP Suite licensing FAQ

## Can I use a community recipe without putting my software under the AGPL?

Yes. [MCP Suite Recipes](https://github.com/rehanhaider/mcpsuite-recipes)
is for independently written recipes, approval-policy presets and schema
packs. MCP Suite consumes them as configuration data. They are
licensed under [Apache-2.0](https://github.com/rehanhaider/mcpsuite-recipes/blob/main/LICENSE).
Using, modifying or deploying that configuration on its own creates no AGPL
obligation.

For example, you can adapt a preset that requires approval before a bulk
update and use it in your company. If you also change the CRM code that
enforces approvals, the CRM license applies to those code changes. Copying
CRM source into a recipe does not relicense that source.

## Can I run the CRM for my business?

Yes. You can run the unmodified [AGPL-3.0-only CRM](../LICENSE) for your
team, including for commercial use. Your contacts, deals and other business
records remain your data. Running the CRM does not require publishing them.

## What if I modify the CRM and let people use it over a network?

Under [AGPL section 13](../LICENSE#L540), prominently offer everyone who
uses your modified version remotely a way to download its Corresponding
Source at no charge. This includes colleagues using it over an internal
network. A link in the application to the exact source you run, including
your changes and the scripts needed to build and install it, can provide
that access.

If you distribute copies of the CRM, including container images, the
distribution rules in AGPL sections 4–6 also apply.

## How can MCP Suite offer paid hosting?

The AGPL permits charging for hosting. Customers can pay an operator to
run the CRM or [self-host it](../INSTALL.md). The same source obligations
apply to a modified CRM whether access is paid or free. The operator's
separate site and billing system are outside this repository.

## What if I share a recipe I changed?

Under [Apache-2.0 section 4](https://github.com/rehanhaider/mcpsuite-recipes/blob/main/LICENSE#L90),
include the license, mark changed files, retain applicable notices and
pass on any required NOTICE attribution. You can keep private adaptations
private.

## Who owns contributions?

Contributors keep their copyright. [CRM contributions](../CONTRIBUTING.md)
use AGPL-3.0-only and require a [Developer Certificate of Origin](../DCO)
sign-off. [Recipe contributions](https://github.com/rehanhaider/mcpsuite-recipes/blob/main/CONTRIBUTING.md)
use Apache-2.0, the same license recipients receive. The
[trademark policy](../TRADEMARKS.md) covers the MCP Suite name and logo.
