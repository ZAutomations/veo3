from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from desktop_app import blocking_review_log
silent='RECOVERY_REVIEW_REQUIRED: This is a silent story.'
verified='Verified scene IDs map each completed video asset to its story scene.'
assert 'RECOVERY_REVIEW_REQUIRED' not in blocking_review_log(silent+'\n'+verified+'\nDOWNLOAD FAILED: Scene 1: upscaled download was canceled.')
assert silent in blocking_review_log(silent)
assert silent in blocking_review_log(verified+'\n'+silent)
assert 'RECOVERY_REVIEW_REQUIRED: identity mismatch' in blocking_review_log(silent+'\n'+verified+'\nRECOVERY_REVIEW_REQUIRED: identity mismatch')
print('PASS: later verified scene IDs supersede only stale silent-order diagnostics; current identity/order errors still block retries.')

partial='Partial scene-ID recovery could not safely resolve all scenes: RECOVERY_REVIEW_REQUIRED: Scene 2 source prompt did not resolve to one unique completed asset; no scene filenames assigned.'
inventory='Completed Agent batch checkpoint and full asset inventory verified. Downloading each unique video asset once; scene order will be resolved from its narration, not the shared batch prompt.'
failure='DOWNLOAD FAILED: Download option was missing, covered or moving; no transfer requested.'
assert blocking_review_log('\n'.join((partial, inventory, failure))) == inventory+'\n'+failure
assert partial in blocking_review_log(partial+'\n'+failure)
assert partial in blocking_review_log(inventory+'\n'+partial)
for review in ('RECOVERY_REVIEW_REQUIRED: unresolved scene order', 'FLOW_REVIEW_REQUIRED: content policy'):
    assert review in blocking_review_log('\n'.join((partial, inventory, review, failure)))
print('PASS: verified asset collection can retry a menu failure while genuine review errors still block.')
