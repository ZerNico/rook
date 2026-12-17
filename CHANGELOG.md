# Changelog

## [0.9.0](https://github.com/ZerNico/rook/compare/v0.8.0...v0.9.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* POST /api/reviews and POST /api/reviews/:id/continue no longer accept a token allowance, and Review no longer has autoContinue.

### Features

* post automatic reviews that leave a small, named gap ([c23db32](https://github.com/ZerNico/rook/commit/c23db32e89f51c207d4b3aae2d280c69cf77e9bb))
* remove budgeted automatic continuation ([433c335](https://github.com/ZerNico/rook/commit/433c3356908cea83abb43063aef483714add0278))
* **reviewer:** let groups read past their planned rounds ([47db7b8](https://github.com/ZerNico/rook/commit/47db7b8dba63eac60f983932ac7f2fbf06b29c50))
* **reviewer:** record what stopped an investigation with open files ([ab27daf](https://github.com/ZerNico/rook/commit/ab27daf6385dc5eac789e65a163929515cdb183c))
* **reviewer:** require a disposition for every assessed file ([ee31cf3](https://github.com/ZerNico/rook/commit/ee31cf3c2b9feca474549ca41fb3dded62df1570))
* **reviewer:** seed second looks with what the first look needed ([d939bd2](https://github.com/ZerNico/rook/commit/d939bd2f16b254dd00ec022afa72fa80cbeb4b9c))
* **web:** point older runs to the newer review of their pull request ([5c3ca08](https://github.com/ZerNico/rook/commit/5c3ca08bf297f5604d6795ede9f22fedb952ff1b))


### Bug Fixes

* keep provider error text out of posted reviews ([04741b9](https://github.com/ZerNico/rook/commit/04741b96b4cecf6a2f34d52d15bf0e374ed64d79))
* measure a posted gap over the run's own lines and name every file ([f36de29](https://github.com/ZerNico/rook/commit/f36de29ef604f78140ee7a921d618692aba7e4e6))
* **reviewer:** give loosely worded needs their second look ([2822a9c](https://github.com/ZerNico/rook/commit/2822a9c663ca15698b613fa59efcf9b8aedbc129))
* **reviewer:** never let reading past a share starve later groups ([7ca9960](https://github.com/ZerNico/rook/commit/7ca99605ca4aa9e54a44396463cf70501569491c))
* **server:** post a completed series over a review posted with a gap ([0b54615](https://github.com/ZerNico/rook/commit/0b546154bbd0d1530b41d6650a647b59fd0b4506))

## [0.8.0](https://github.com/ZerNico/rook/compare/v0.7.1...v0.8.0) (2026-12-16)


### Features

* **web:** make New review a quick action ([dccc174](https://github.com/ZerNico/rook/commit/dccc174dc9688388ea1a2cb22c256a4e5a9a0a9c))
* **web:** one quiet row per provider, honest test status ([e6fb533](https://github.com/ZerNico/rook/commit/e6fb53385ee0c7ce74571ebb808b66c1df502f2a))
* **web:** split Settings into sections with explicit limit choices ([8d05124](https://github.com/ZerNico/rook/commit/8d0512425eb713cc5dcc6569d7a4f5c0fb2810f6))

## [0.7.1](https://github.com/ZerNico/rook/compare/v0.7.0...v0.7.1) (2026-12-16)


### Bug Fixes

* clear the Checks warning once GitHub grants the permission ([b278b25](https://github.com/ZerNico/rook/commit/b278b25330de664a2b732222f4656d2fc6136379))
* **web:** drop the Needs attention group from the inbox ([817d650](https://github.com/ZerNico/rook/commit/817d650d4bf2bcbbc47295b9eb3b9daab5c60ea0))

## [0.7.0](https://github.com/ZerNico/rook/compare/v0.6.0...v0.7.0) (2026-12-16)


### Features

* group the high-level summary into release notes ([931a012](https://github.com/ZerNico/rook/commit/931a01248506cac14dce51f72ce66ac0a1d531b7))
* let the operator skip pull requests by author or title ([f003adc](https://github.com/ZerNico/rook/commit/f003adc1ea75f0f1ecb80d284e165d194ef96d4d))
* skip automatic reviews from the PR description ([2537138](https://github.com/ZerNico/rook/commit/25371386c695d847eb6baa8760e7e2d3adca94a2))
* **web:** redesign Repositories as a list beside one repository ([fdb16b3](https://github.com/ZerNico/rook/commit/fdb16b3c893973134dc140381e6d9aece3dccfe9))


### Bug Fixes

* **github:** recheck a missing checks permission before giving up ([4693b90](https://github.com/ZerNico/rook/commit/4693b90e8d4475995a8b8644b11c3e74f7ea7cd1))
* **web:** return from new review, honest setup summary, one set of terms ([6cee2c1](https://github.com/ZerNico/rook/commit/6cee2c1da9fb424f636a262c18d23e1ebb44558b))
* **web:** shorten the connection banner ([540c33e](https://github.com/ZerNico/rook/commit/540c33ed7ce1194651b49e8f602b6deb2f8fbaf0))

## [0.6.0](https://github.com/ZerNico/rook/compare/v0.5.0...v0.6.0) (2026-12-16)


### Features

* create GitHub Apps for organizations and return to setup ([0bd6c0f](https://github.com/ZerNico/rook/commit/0bd6c0f82c8332cde094faff537da24312fdc59b))
* **web:** add a guided first-run setup ([de98116](https://github.com/ZerNico/rook/commit/de981161cfd037ca60f0a3189c3b5fe4d9b00516))


### Bug Fixes

* pull build images from public mirrors pinned by digest ([131647c](https://github.com/ZerNico/rook/commit/131647cde9f7769a8fc2b5d2246e9234bd78247c))
* pull the SBOM scanner from the mirror too ([d505bce](https://github.com/ZerNico/rook/commit/d505bcef88202462da097cc47af9c9afda0be479))
* send the webhook configuration as the request body ([13ed914](https://github.com/ZerNico/rook/commit/13ed914c26597b9b14680817d0e742610e2b1590))

## [0.5.0](https://github.com/ZerNico/rook/compare/v0.4.2...v0.5.0) (2026-12-16)


### Features

* place the summary at a CodeRabbit placeholder and follow summary instructions ([5735fee](https://github.com/ZerNico/rook/commit/5735fee96639b4cf3f3befaaae4100ab8e08bac3))
* wake polling from GitHub webhooks and set up Apps from Rook ([b99930a](https://github.com/ZerNico/rook/commit/b99930a5d43b204e4ad0ffe483898fb2389fb2b4))


### Bug Fixes

* ask the reviewer for plain sentences without semicolons or dashes ([a976c84](https://github.com/ZerNico/rook/commit/a976c8445ce780a4cddd7d6cac599c6da54ad49e))
* give switches an even inset around the thumb ([2529e57](https://github.com/ZerNico/rook/commit/2529e5727186318a6513c8f5e716321d00c6b153))
* recheck earlier findings with tools and explain what Rook couldn't tell ([50aa9f6](https://github.com/ZerNico/rook/commit/50aa9f67f21c9ce2811d119db5d18070532188c4))

## [0.4.2](https://github.com/ZerNico/rook/compare/v0.4.1...v0.4.2) (2026-12-14)


### Bug Fixes

* stop sending If-Match when updating the PR description ([ee1340e](https://github.com/ZerNico/rook/commit/ee1340e9f3d00b11dab783987fdbde20698325c8))

## [0.4.1](https://github.com/ZerNico/rook/compare/v0.4.0...v0.4.1) (2026-12-14)


### Bug Fixes

* publish a finished continuation of an automatic review that may post ([5e20083](https://github.com/ZerNico/rook/commit/5e20083a3d116cfc844013bd1cb2cb9c9b83cc59))
* size default review budgets by conversation cost ([53406ca](https://github.com/ZerNico/rook/commit/53406ca3108967b59c04e3ab2668aa054d2b7f69))

## [0.4.0](https://github.com/ZerNico/rook/compare/v0.3.0...v0.4.0) (2026-12-14)


### Features

* stop reviews of merged pull requests, raise large-review limits and polish copy ([6a5ef9d](https://github.com/ZerNico/rook/commit/6a5ef9da5c9157d5ebeb9e59bdad5a09296be7d9))

## [0.3.0](https://github.com/ZerNico/rook/compare/v0.2.0...v0.3.0) (2026-12-14)


### Features

* scope automatic reviews, improve large PR coverage and simplify setup ([8f88aa0](https://github.com/ZerNico/rook/commit/8f88aa0af5eedc8866cbaa627e527d04df0489c6))

## [0.2.0](https://github.com/ZerNico/rook/compare/v0.1.0...v0.2.0) (2026-12-14)


### Features

* show live GitHub review progress and support pluggable code hosts ([518f014](https://github.com/ZerNico/rook/commit/518f0140e64df65718c250e937798e2284d7ff26))

## 0.1.0 (2026-12-13)


### Features

* introduce Rook, a self-hosted GitHub pull request reviewer ([679156e](https://github.com/ZerNico/rook/commit/679156efb68c045cb48de98698bb47bdd77e6535))
