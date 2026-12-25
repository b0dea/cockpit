---
"@b00dea/cockpit": patch
---

`setup` can fill in the throwaway secrets a local stack needs, so a project no longer writes a script for it. In a
tracked environment template, a token in a value becomes fresh random bytes when the instance is created:

```dotenv
SESSION_KEY={generate:hex:32}
WEBHOOK_SECRET=whsec_{generate:base64:32}
```

The stack's own env files can have a template too. `setup` creates the instance and any directory it needs, such as an
ignored `env/.secrets`, and the guard keeps agents out of it as it does for a sibling's:

```toml
[environment]
env_files = [{ template = "env/stack.env.example", instance = "env/.env.local" }]
```

When a template gains keys, `setup` now appends exactly those keys to an existing instance and lists their names. It
changes no line that is there. Before, it left the instance alone and `doctor` reported the missing keys. `setup` now
refuses, naming the line, where an existing instance repeats a key or spreads a value over several lines, because it
cannot tell which keys are missing. `doctor` already failed on most such files, and now also fails where a line inside a
quoted value looks like a key of its own. No generated value is printed or recorded.

`setup` now refuses an instance Git already tracks with `SECRET_FILE_TRACKED`, because an ignore rule does not keep that
file out of a commit. It also refuses, naming the file, a template it cannot read and a file larger than cockpit reads.
