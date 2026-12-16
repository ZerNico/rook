# Changelog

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
