# Dependency Watch public-repository coverage benchmark

Generated: 2026-12-05T15:01:25.880Z

> This is an observed run over a small, curated set of public repositories. It documents these samples only; it is not a statistical estimate of all GitHub repositories or a guarantee of full repository coverage.

## Summary

- Public repositories sampled: 13
- Lockfiles successfully parsed and checked against OSV: 13
- Exact package versions checked against OSV: 5585
- Advisory matches returned by OSV: 243
- Lockfile entries skipped by parsers: 170

## Sample results

| Repository | Ecosystem / lockfile | Lockfile read | Exact versions checked | Entries skipped | OSV matches | Branch / reason |
|---|---|---:|---:|---:|---:|---|
| [`axios/axios`](https://github.com/axios/axios) | npm / package-lock | [`package-lock.json`](https://github.com/axios/axios/blob/v1.x/package-lock.json) | 679 | 0 | 0 | v1.x branch |
| [`vitejs/vite`](https://github.com/vitejs/vite) | npm / pnpm | [`pnpm-lock.yaml`](https://github.com/vitejs/vite/blob/main/pnpm-lock.yaml) | 1213 | 140 | 6 | main branch |
| [`facebook/react`](https://github.com/facebook/react) | npm / Yarn | [`yarn.lock`](https://github.com/facebook/react/blob/main/yarn.lock) | 2047 | 0 | 132 | main branch |
| [`python-poetry/poetry`](https://github.com/python-poetry/poetry) | Python / Poetry | [`poetry.lock`](https://github.com/python-poetry/poetry/blob/main/poetry.lock) | 77 | 0 | 0 | main branch |
| [`rust-lang/cargo`](https://github.com/rust-lang/cargo) | Rust / Cargo | [`Cargo.lock`](https://github.com/rust-lang/cargo/blob/master/Cargo.lock) | 481 | 28 | 32 | master branch |
| [`gin-gonic/gin`](https://github.com/gin-gonic/gin) | Go modules | [`go.sum`](https://github.com/gin-gonic/gin/blob/master/go.sum) | 40 | 0 | 11 | master branch |
| [`mastodon/mastodon`](https://github.com/mastodon/mastodon) | Ruby / Bundler | [`Gemfile.lock`](https://github.com/mastodon/mastodon/blob/main/Gemfile.lock) | 346 | 1 | 0 | main branch |
| [`symfony/demo`](https://github.com/symfony/demo) | PHP / Composer | [`composer.lock`](https://github.com/symfony/demo/blob/main/composer.lock) | 154 | 0 | 8 | main branch |
| [`SonarSource/sonarlint-intellij`](https://github.com/SonarSource/sonarlint-intellij) | Java / Gradle | [`gradle.lockfile`](https://github.com/SonarSource/sonarlint-intellij/blob/master/gradle.lockfile) | 247 | 0 | 20 | master branch |
| [`phoenixframework/phoenix`](https://github.com/phoenixframework/phoenix) | Elixir / Mix | [`mix.lock`](https://github.com/phoenixframework/phoenix/blob/main/mix.lock) | 40 | 0 | 33 | main branch |
| [`CCExtractor/taskwarrior-flutter`](https://github.com/CCExtractor/taskwarrior-flutter) | Dart / Pub | [`pubspec.lock`](https://github.com/CCExtractor/taskwarrior-flutter/blob/main/pubspec.lock) | 204 | 1 | 0 | main branch |
| [`Mongo2Go/Mongo2Go`](https://github.com/Mongo2Go/Mongo2Go) | .NET / NuGet | [`src/Mongo2Go/packages.lock.json`](https://github.com/Mongo2Go/Mongo2Go/blob/main/src/Mongo2Go/packages.lock.json) | 39 | 0 | 1 | main branch |
| [`pointfreeco/swift-composable-architecture`](https://github.com/pointfreeco/swift-composable-architecture) | Swift / SwiftPM | [`Package.resolved`](https://github.com/pointfreeco/swift-composable-architecture/blob/main/Package.resolved) | 18 | 0 | 0 | main branch |

## What was skipped

Parser skip reasons across the successful samples:

- **140 — lock entry has no exact version**
- **30 — source is not a supported registry**

## Method and limits

The benchmark reads the named public lockfile path and branch listed in its sample manifest, parses that file with the same `scanner-core.js` parser used by the app and CLI, and submits each parsed exact package version to OSV's public query-batch API. Counts include versions only after their OSV request succeeds. The configured branches can move; the report records the branch name and retrieval time. A failed download is listed as not checked.

This measures parsing and version-check coverage for these selected files. It does not prove that every dependency source, optional platform package, generated file, or repository type is supported. Some lockfiles retain checksums for versions not selected by a build (notably `go.sum`). A clean OSV response means no matching record was returned at scan time, not that a package is free of vulnerabilities.

OSV receives package names, ecosystems, and exact versions. The benchmark reads only public GitHub repository files and sends no private project data.

