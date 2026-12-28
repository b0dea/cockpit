---
"@b00dea/cockpit": patch
---

The guard reads the command behind an assignment that appends or sets one element. It took `A+=1` in `A+=1 rm -rf .cockpit`, and `a.b=1` in `env a.b=1 rm -rf .cockpit`, for the program and judged nothing after it.
