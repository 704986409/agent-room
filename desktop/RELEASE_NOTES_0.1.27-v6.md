# Agent Room Desktop 0.1.27-v6

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v6** / `desktop-v0.1.27-v6`.

- Gemini (agy) login is judged by a successful `agy models` parse, which is written to the process model cache immediately.
- While the login window is open, each `agy models` attempt times out after 2 seconds and kills the whole process tree (Windows `taskkill /T /F`, POSIX process group). The next attempt starts 1 second after the previous one ends. At most one request is in flight.
- On success: stop polling, close the login window, kill the login CLI tree, and return to the host UI with the model list filled. Hosting is not started automatically; the user picks a model and clicks host.
- Closing the login window mid-way stops polling and uses the last fetch result. Other CLIs and non-login `agy models` probes keep the existing 12s timeout, but those timeouts also kill the process tree.
