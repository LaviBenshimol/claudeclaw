---
description: Show WhatsApp integration status and manage bridge
---

Show the WhatsApp integration status. Check the following:

1. **Configuration**: Read `.claude/claudeclaw/settings.json` and check if `whatsapp.enabled` is true. Show:
   - Master number (masked: show last 4 digits)
   - Allowed numbers
   - Group settings (enabled, mentionOnly, allowedGroups)
   - Alert settings (forwardHeartbeat, forwardJobs, newContact)

2. **Global Session**: Read `.claude/claudeclaw/session.json` and show:
   - Session UUID (first 8 chars)
   - Created at
   - Last used at
   - Note: This session is shared across heartbeat, cron jobs, Telegram, Discord, and WhatsApp messages.

3. **Bridge Status**: Try to reach the WhatsApp bridge at `http://127.0.0.1:4633/status` and show:
   - Connected: yes/no
   - Connected user (name/id)

4. **If $ARGUMENTS contains "clear"**: Delete `.claude/claudeclaw/session.json` to reset the global session. Confirm to the user.

5. **Running**: Check if the daemon is running by reading `.claude/claudeclaw/daemon.pid`. The WhatsApp bridge runs as a subprocess of the daemon when enabled.

Format the output clearly for the user.
