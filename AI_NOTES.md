# AI notes

Codex reviewed the existing JavaScript and SQLite implementation against the assignment, fixed webhook validation and run updates, and checked the result with Node’s test runner, the simulator, Chrome, and a Postman collection run through Newman.

Two corrections during this Codex session:

1. Codex first used `node --run` to launch the simulator with `.env`. The subprocess did not see the loaded configuration in the local check. A small Node launcher now reads the environment and passes the port and secret to the supplied simulator.
2. Codex’s first Postman pre-request script declared `CryptoJS`, which Newman already exposed in its script scope. The first collection run failed. Using a distinct local name allowed the requests to be signed and all assertions to pass.

The original AI tools and any earlier overrides still need author confirmation. The author also needs to identify a part they personally wrote or rewrote.
