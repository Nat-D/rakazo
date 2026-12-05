# Focus board settings (fork)

The Focus board (`docs/plans/focus-board.md`) is a fork feature of `Nat-D/rakazo`. It is off unless
the server's environment turns it on. Values live in the server's `.env` only, never in the
repository. This page lists names only.

| Variable                      | Needed for        | Notes                                                                                                   |
| ----------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------- |
| `FORK_FOCUS_BOARD`            | the whole feature | `on` turns it on. Anything else, or unset, keeps upstream behaviour. Not a secret.                      |
| `HUB_OBSERVER_URL`            | hub status        | The hub's observer origin (scheme, host and port, no path), reached over the tailnet.                   |
| `HUB_OBSERVER_TOKEN`          | hub status        | A read-only observer token from the hub (it starts with `hubobs_`; any other token is refused). Secret. |
| `HUB_OBSERVER_WEBHOOK_SECRET` | hub pushes        | The hub's push signing secret, at least 32 characters. Secret. Without it, Rakazo only polls.           |

- Hub status needs `FORK_FOCUS_BOARD=on` and both `HUB_OBSERVER_URL` and `HUB_OBSERVER_TOKEN`. Without
  them, hub chips on the board say "unknown".
- With all three hub variables set, the hub pushes to `POST /api/v1/integrations/hub/events` on the
  API's own listener (`API_PORT`, 3100), over the tailnet through the web server's `/api` proxy. The public inbound listener never serves that path, and no
  public ingress is needed.
- A misconfigured value is logged by its variable name, never its value, and that part stays off.
- Changes take effect when the service restarts.
