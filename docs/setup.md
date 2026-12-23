# Set up Rook

After you [install Rook](installation.md) and create the administrator, Rook opens `/welcome`. You can skip any step. To pick up at the first unfinished step, choose **Set up Rook** in the empty inbox or **Settings → General → Run setup again**. An existing installation with an App and a model won't redirect you to setup.

## 1. Connect GitHub

Choose **Read only** for a private review. Choose **Post reviews** if you want Rook to write to GitHub. This choice also sets the [default mode for new repositories](automation.md#repository-modes), even if you connect an existing App.

Select your personal account or an organization you own. Review the permissions, then choose **Create App on GitHub**. Rook sends GitHub a manifest for a private App. Confirm the name on GitHub. When GitHub redirects you back, Rook saves the App ID and encrypts the private key and any webhook secret.

| Choice | Permissions requested |
| --- | --- |
| Read only | Read repository metadata, contents and pull requests |
| Post reviews | Read metadata, read and write contents, pull requests and checks. Contents needs write access only to [resolve threads](publishing.md#resolving-addressed-findings) |
| Either choice at a public HTTPS address | Also read issues and subscribe to **Pull request**, **Issue comment** and **Pull request review comment** events for [instant updates](automation.md#instant-updates) |

Already have an App? Choose **I already have an App** and enter its App ID and private key, not a personal access token. The connection options are also available under **Repositories**. GitHub may require approval on the installation after a permission change.

## 2. Choose repositories

Select **Choose on GitHub** and install the App on one test repository. Rook syncs the repository list when you return.

**Read only** still allows automatic private reviews, which can incur model charges. Choose **Manual only** for the test repository if you want to decide when to run each review. **Private** and **Review and post** follow new pull requests without needing a manual review first.

## 3. Add a model

Choose the OpenAI, OpenRouter or Ollama preset, or enter an OpenAI-compatible Chat Completions base URL. Include `/v1` if your endpoint requires it. Enter the model ID and an API key if required. The model must support tool calls and JSON schema structured output. A ChatGPT subscription login isn't an API credential.

The endpoint must be reachable from Rook, not just your browser. Inside Docker, `localhost` refers to Rook’s own container.

Saving a connection doesn't contact the provider. **Save and test** sends synthetic prompts, not repository code. Tests and reviews can incur charges. Use an endpoint approved for the code you plan to review. See [what leaves the instance](security.md#what-leaves-the-instance).

## 4. Check the setup

**Done** shows the App, posting mode, repositories, model and how Rook checks for changes. By default it polls every 30 seconds. A webhook can notify it sooner.

To change the model used for automatic reviews later, open **Providers** and choose **Make default** from the provider's menu.

## Start a review

Choose **New review**, select the repository, an open pull request and a model, then choose **Start private review**. Rook sends selected code to the provider but writes nothing to GitHub.

Check the pinned revision, file exclusions and skipped lines. Read the findings beside the diff, then open **GitHub preview** to inspect the proposed summary, walkthrough and comments. Viewing a saved result doesn't call the model.

Next: [Read a review](reviews.md), [publish a saved review](publishing.md#publish-one-review) or [set up automation](automation.md).
