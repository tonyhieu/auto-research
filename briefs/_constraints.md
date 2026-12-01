## Constraints

- Class-project scale: experiments must be feasible with small models and modest compute; prefer toy or small-scale analogues that test the core claim.
- The python_run sandbox is CPU-only (numpy, scipy, sympy, scikit-learn; no torch): use it for toy models, simulations, and quick math checks, not LLM training.
- There is no GPU or real LLM inside a run; a topic that needs either cannot be tested here. The data available is listed in each prompt's Sandbox data section.
