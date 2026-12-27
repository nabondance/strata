# Changelog

## [0.10.0](https://github.com/nabondance/strata/compare/v0.9.0...v0.10.0) (2026-12-27)


### Features

* check session-start limits against each agent's own token count ([#98](https://github.com/nabondance/strata/issues/98)) ([8110441](https://github.com/nabondance/strata/commit/8110441c30043c7354c1efdffd398c60984ff687))
* show agent plugins by state through history for every tool ([#90](https://github.com/nabondance/strata/issues/90)) ([bee2e98](https://github.com/nabondance/strata/commit/bee2e983ca32726d8fa93b615177ec0a77399ad8))


### Bug Fixes

* count at session start what Claude Code loads there ([#102](https://github.com/nabondance/strata/issues/102)) ([d7cc011](https://github.com/nabondance/strata/commit/d7cc011474d8fd48930f6b7519d1a65a2eb9f858))
* measure a Claude skill's listing as Claude Code sends it ([#104](https://github.com/nabondance/strata/issues/104)) ([8a5e699](https://github.com/nabondance/strata/commit/8a5e6997588879cdff89fc3e32c07429a5fa0152))
* read Claude imports in the text Claude Code reads ([#103](https://github.com/nabondance/strata/issues/103)) ([3e15884](https://github.com/nabondance/strata/commit/3e158841b7b30bf818b207c03a7b7e797dfe0a5c))

## [0.9.0](https://github.com/nabondance/strata/compare/v0.8.1...v0.9.0) (2026-11-21)


### Features

* publish the README image from the Action with image-branch ([#87](https://github.com/nabondance/strata/issues/87)) ([4c149de](https://github.com/nabondance/strata/commit/4c149deb87b996d76bd8a7c71fb489e442d645d5))

## [0.8.1](https://github.com/nabondance/strata/compare/v0.8.0...v0.8.1) (2026-11-14)


### Bug Fixes

* verify the npm package with an npm that lists verified packages ([#83](https://github.com/nabondance/strata/issues/83)) ([c498397](https://github.com/nabondance/strata/commit/c4983971fcd93218940247d282801c9ad376ab59))

## [0.8.0](https://github.com/nabondance/strata/compare/v0.7.0...v0.8.0) (2026-11-08)


### Features

* add a switch to space the history chart's bars by time ([#71](https://github.com/nabondance/strata/issues/71)) ([d38b6a6](https://github.com/nabondance/strata/commit/d38b6a6cf5c2c2a6d38bab35719d783fa40aa1e2))
* carry every repeated revision field forward (schema 22), and fix report issues found on the demo site ([#73](https://github.com/nabondance/strata/issues/73)) ([c6a9b8c](https://github.com/nabondance/strata/commit/c6a9b8c2bb7a1e96290a6f8511b25e074477f390))
* give every change its own bar in time spacing, and drag to zoom the history chart ([#78](https://github.com/nabondance/strata/issues/78)) ([48724f4](https://github.com/nabondance/strata/commit/48724f4a29e44df246d5bf749731a9d38d016232))
* group the timeline by change and draw the masthead ungrouped ([#70](https://github.com/nabondance/strata/issues/70)) ([9458deb](https://github.com/nabondance/strata/commit/9458debdc9c6f73df717e8637cc5b2600a38bd5b))
* in time spacing, give each day with a change its own bar ([#75](https://github.com/nabondance/strata/issues/75)) ([db2e195](https://github.com/nabondance/strata/commit/db2e19505135e3b199b054466a58ac0fc100c0c5))
* publish a demo gallery of Strata reports to GitHub Pages ([#69](https://github.com/nabondance/strata/issues/69)) ([d9714dc](https://github.com/nabondance/strata/commit/d9714dce04e200efab80e4fecabdf4ddde039d16))
* run the published npm package in the Action at a release ([#66](https://github.com/nabondance/strata/issues/66)) ([7bec3a8](https://github.com/nabondance/strata/commit/7bec3a886eb4e538b8faee5448a33643c63133cd))


### Bug Fixes

* keep the slider over the selected bar, and hide view tabs that repeat All files ([#72](https://github.com/nabondance/strata/issues/72)) ([91775a8](https://github.com/nabondance/strata/commit/91775a8c1f2e6ebb0eec8b45d005706de1b5965c))
* slow down on count rate limits instead of falling back, and say a rerun resumes ([#74](https://github.com/nabondance/strata/issues/74)) ([08a8222](https://github.com/nabondance/strata/commit/08a82222684aa0cbb37faca3dd81bb61ae582f06))
* trim helper text in the report and the analyze summary ([#79](https://github.com/nabondance/strata/issues/79)) ([af1ee24](https://github.com/nabondance/strata/commit/af1ee245330e2a155713dc9a51f1f3d24648f0ec))

## [0.7.0](https://github.com/nabondance/strata/compare/v0.6.0...v0.7.0) (2026-10-31)


### ⚠ BREAKING CHANGES

* launch polish: compact schema 21, diff refs, import parsing, report readability ([#64](https://github.com/nabondance/strata/issues/64))
* --tokenizer (and the cl100k_base encoding), --model, --codex-model, and --provider-api are removed, and the Action no longer takes tokenizer or model inputs.

### Features

* count Codex exactly by default and remove --tokenizer, --model, --codex-model, and --provider-api ([#63](https://github.com/nabondance/strata/issues/63)) ([d97514f](https://github.com/nabondance/strata/commit/d97514fada4d2ec494e4364aaa3edfcd047fb692))
* launch polish: compact schema 21, diff refs, import parsing, report readability ([#64](https://github.com/nabondance/strata/issues/64)) ([3f4d122](https://github.com/nabondance/strata/commit/3f4d122e38f9f2938ff905e16951078f8d01405b))


### Performance Improvements

* read each blob once through one shared content pass ([#61](https://github.com/nabondance/strata/issues/61)) ([e40be21](https://github.com/nabondance/strata/commit/e40be21c85184bcad6927e6d9ab7845d31ba597f))

## [0.6.0](https://github.com/nabondance/strata/compare/v0.5.0...v0.6.0) (2026-10-29)


### Features

* add opt-in token limits to strata diff, analyze, and the PR Action ([#52](https://github.com/nabondance/strata/issues/52)) ([8f2a9d0](https://github.com/nabondance/strata/commit/8f2a9d00079f92e5123223ea2d789534bae6fb0c))
* make the Action a one-step Marketplace action with outputs ([#56](https://github.com/nabondance/strata/issues/56)) ([38af468](https://github.com/nabondance/strata/commit/38af4681416379e118775b5de704174f0d831511))


### Bug Fixes

* inset the report's dropdown arrow from the field border ([#54](https://github.com/nabondance/strata/issues/54)) ([9dd0965](https://github.com/nabondance/strata/commit/9dd096519a489e41266e1b3f259ebf4fa6bffbd6))

## [0.5.0](https://github.com/nabondance/strata/compare/v0.4.1...v0.5.0) (2026-10-24)


### Features

* accept analyse as an alias for the analyze command ([#40](https://github.com/nabondance/strata/issues/40)) ([c81eebf](https://github.com/nabondance/strata/commit/c81eebfb1c3e6cdd5107bc31ad125cace6b2565d))
* draw a configuration map of paths and Claude imports ([#45](https://github.com/nabondance/strata/issues/45)) ([951a459](https://github.com/nabondance/strata/commit/951a4596787548f0dfa16d25d22f023a58c4144e))
* list the MCP servers tracked files define ([#42](https://github.com/nabondance/strata/issues/42)) ([0f4cb52](https://github.com/nabondance/strata/commit/0f4cb52b16538739d8fdb2b66d3a12b5058041a6))
* report instruction age and survival ([#44](https://github.com/nabondance/strata/issues/44)) ([46ea5e1](https://github.com/nabondance/strata/commit/46ea5e1333fdfcb19539d211b1cdc8cdfef66af4))


### Bug Fixes

* bring the bundled interpretation skill up to date with the report ([#49](https://github.com/nabondance/strata/issues/49)) ([15fe0dc](https://github.com/nabondance/strata/commit/15fe0dc45cbbca3d5263bb5dc9f97ca878d717b0))
* make muted report text easier to read in dark mode ([#46](https://github.com/nabondance/strata/issues/46)) ([5629399](https://github.com/nabondance/strata/commit/5629399ef483b432f8b4b184daa920eef3226d03))
* say when an import past the depth limit points outside the repository ([#50](https://github.com/nabondance/strata/issues/50)) ([b9e007e](https://github.com/nabondance/strata/commit/b9e007e14d1493c289c7d18e465ab3a186f110d6))
* stop shipping README images and keep version pins current on release ([#43](https://github.com/nabondance/strata/issues/43)) ([3c5d6fa](https://github.com/nabondance/strata/commit/3c5d6fa4475c1faba3e17660476508694c3fa01a))

## [0.4.1](https://github.com/nabondance/strata/compare/v0.4.0...v0.4.1) (2026-10-18)


### Bug Fixes

* clean up timeline selection, add arrow-key navigation, and fix the edited legend mark ([#38](https://github.com/nabondance/strata/issues/38)) ([4b6fdae](https://github.com/nabondance/strata/commit/4b6fdaeb75950ed0b86e5765a332af759d8aee69))

## [0.4.0](https://github.com/nabondance/strata/compare/v0.3.0...v0.4.0) (2026-10-18)


### Features

* add a Cursor configuration adapter ([#30](https://github.com/nabondance/strata/issues/30)) ([0a82ab5](https://github.com/nabondance/strata/commit/0a82ab5c95b8ffaa2a5a2d48086537993adab027))
* add a GitHub Copilot configuration adapter ([#32](https://github.com/nabondance/strata/issues/32)) ([38bedfa](https://github.com/nabondance/strata/commit/38bedfa3f481f261f01266633b7699155ce394c5))
* draw the treemap as named category layers that move between revisions ([#33](https://github.com/nabondance/strata/issues/33)) ([42e5438](https://github.com/nabondance/strata/commit/42e5438fe8ec66b95c9420ea31ccf3bd1314ea47))
* measure the skill name and description agents list before use ([#26](https://github.com/nabondance/strata/issues/26)) ([93f48ca](https://github.com/nabondance/strata/commit/93f48ca985b193918592579edb63e97b89f35bc3))
* name submodules that hold agent configuration Strata did not analyze ([#27](https://github.com/nabondance/strata/issues/27)) ([049f47c](https://github.com/nabondance/strata/commit/049f47c086121282c65563d1de60af357bc4e563))
* resolve Claude [@path](https://github.com/path) imports against the Git tree ([#31](https://github.com/nabondance/strata/issues/31)) ([75084d4](https://github.com/nabondance/strata/commit/75084d40d0e1b69403dec48ffac0bd51c4c84d60))
* separate what each agent reads at session start from on-demand context ([#35](https://github.com/nabondance/strata/issues/35)) ([6f97670](https://github.com/nabondance/strata/commit/6f97670a6af44999b1c438c519611523799ca3eb))

## [0.3.0](https://github.com/nabondance/strata/compare/v0.2.2...v0.3.0) (2026-10-16)


### Features

* count tokens precisely with one `--precise` flag and no API key: a signed-in `ant` or `gcloud` account, then an API key, then a local tokenizer, then the estimate, saying what was sent where ([#25](https://github.com/nabondance/strata/issues/25)) ([b11dbcc](https://github.com/nabondance/strata/commit/b11dbcce9e785db47d40c299645a741ca7f094f8))
* follow what Gemini CLI reads for AGENTS.md and .agents/skills ([#23](https://github.com/nabondance/strata/issues/23)) ([0a2b528](https://github.com/nabondance/strata/commit/0a2b528b34298713f4b7c6861c4715ba72cb0902))
* add a shields.io badge output with the latest token total ([#20](https://github.com/nabondance/strata/issues/20)) ([b324bdd](https://github.com/nabondance/strata/commit/b324bdd208284988108924a09ed91f02dcc3e0e4))
* add the Fault line brand, a repository-first report masthead, and dark mode, and trim the report to its core panels ([#18](https://github.com/nabondance/strata/issues/18)) ([0fbac81](https://github.com/nabondance/strata/commit/0fbac81ee002a254e4d6785578842410fedfe107))
* add a minimal SVG image with only the layers, and drop the total outline from the full image ([#16](https://github.com/nabondance/strata/issues/16)) ([357e56e](https://github.com/nabondance/strata/commit/357e56e02b73d7e592873397885001f5df0ada8e))


### Bug Fixes

* open the file table when provider counts are present ([#18](https://github.com/nabondance/strata/issues/18)) ([47d2b7f](https://github.com/nabondance/strata/commit/47d2b7fa7be9fc17f821e68faa722eef87d6855d))
* install pnpm with npm in the composite Action ([#19](https://github.com/nabondance/strata/issues/19)) ([ed0f0fa](https://github.com/nabondance/strata/commit/ed0f0fa7d93973edbf70453c1f42fff0f212bd1f))

## [0.2.2](https://github.com/nabondance/strata/compare/v0.2.1...v0.2.2) (2026-10-12)


### Bug Fixes

* serve README screenshots from the published package ([34cd1d5](https://github.com/nabondance/strata/commit/34cd1d56f80489235ee47e246974a1e88f61ec8d))
* serve README screenshots from the published package ([1c74dd7](https://github.com/nabondance/strata/commit/1c74dd75ba76326baedb7f956a1efd6b69888dcd))

## [0.2.1](https://github.com/nabondance/strata/compare/v0.1.0...v0.2.1) (2026-10-11)

First release published by GitHub Actions. Version 0.2.0 was never published to npm: its publish job failed, so its changes ship here.


### Features

* add SVG image export for READMEs ([268cf7c](https://github.com/nabondance/strata/commit/268cf7c4f7b52ae08c53ec247467a1e2d53ed6ef))


### Bug Fixes

* address review findings on the SVG image and CI guide ([1586237](https://github.com/nabondance/strata/commit/1586237f2f64e68c1dc698a2b30aca8db619a760))
* run release-please from the CLI under the Actions allowlist ([e3a0d6a](https://github.com/nabondance/strata/commit/e3a0d6ac3ed28f54dbfeafc8f5ecb59ab862f9f2))
* publish the release tarball by explicit path ([de3fd09](https://github.com/nabondance/strata/commit/de3fd09079e8dfeb60f5dd7c1ed8786312bff145))
