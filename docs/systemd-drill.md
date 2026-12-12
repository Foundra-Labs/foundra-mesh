# Exercise the systemd workers

The [operating drill](../scripts/systemd-drill.py) uses the [deployed unit templates](../deploy/systemd/README.md) to run both publishers and one follower on a disposable GitHub-hosted Ubuntu 24.04 VM. It generates a new issuer, keys and four synthetic SDK receipts. All transfers use local files on that VM.

## Check the templates locally

Run this from the checkout with Python 3 and `systemd-analyze` installed.

```sh
python3 scripts/systemd-drill.py --check
```

The check renders two named publisher instances and the follower in a temporary directory. It invokes `systemd-analyze --user verify` with a private runtime directory. It needs no administrative privileges. The VM exercise separately checks system-mode startup, account permissions and state writes.

## Run in Actions

Use this step in a trusted `runs-on: ubuntu-24.04` job after installing the [pinned tools](../README.md) and building `meshPolicy` with Lake. The regular runner account needs passwordless sudo. The script checks the GitHub Actions context, runner type, OS version, account and systemd process before requesting privileges.

```yaml
- name: Exercise isolated systemd workers
  if: runner.environment == 'github-hosted' && runner.os == 'Linux'
  env:
    MESH_RUNNER_ENVIRONMENT: ${{ runner.environment }}
  run: python3 scripts/systemd-drill.py --github-hosted
```

The script uses random names for two non-login accounts, runtime units under `/run/systemd/system`, a root-owned application under `/opt` and private state under `/var/lib`. Template substitutions change the paths and account names. The service restrictions and startup checks stay active. A local courier copies only complete ciphertext objects into the reader’s route directories. The issuer key stays in the runner's private workspace.

| Stage | Expected result |
| --- | --- |
| Start both publishers and the follower | A delivers one award. |
| Stop publisher A and take its reader copy offline | B delivers positions two and three. |
| Restart the follower and start publisher A again | A rebuilds its export and delivers position four. All three units are active. |

Each stage checks the source position, reader cursor, ledger position, award count and 32-byte checkpoint tags. A fresh authenticated challenge and reply between the service accounts must return `caught_up`.

On failure, inspect the stage and systemd state fields in the job log. Cleanup stops the temporary units, removes their files, reloads systemd and removes the drill directories and accounts. VM disposal provides the final cleanup boundary after a hard cancellation. For independent-host operation, follow the [deployment guide](../deploy/systemd/README.md).
