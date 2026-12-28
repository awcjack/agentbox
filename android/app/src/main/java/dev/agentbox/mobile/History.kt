package dev.agentbox.mobile

class History(private val rpc: Rpc, private val cache: Cache, private val now: () -> Long = System::currentTimeMillis) {
    suspend fun refresh(profile: String) {
        val cursor = cache.cursor(profile)
        val delta = rpc.sync(profile, cursor)
        require(cursor != null || delta.reset)
        cache.applyDelta(profile, delta)
    }

    suspend fun prune() {
        val day = 86_400_000L
        cache.prune(now() - 7 * day, now() - 30 * day, 500L * 1024 * 1024)
    }

    suspend fun load(profile: String, id: String, older: Boolean = false, version: String? = null): Boolean {
        val window = cache.window(profile, id)
        if (!older && version != null && version == window?.syncedVersion) return false
        var direction = when {
            window == null -> Direction.LATEST
            older -> Direction.OLDER
            else -> Direction.NEWER
        }
        var cursor = when (direction) {
            Direction.LATEST -> null
            Direction.OLDER -> "before" to window!!.before
            Direction.NEWER -> "after" to window!!.after
        }
        while (true) {
            val page = try {
                rpc.messages(profile, id, cursor)
            } catch (error: RpcError) {
                if (cursor == null || error.status != 409 || error.code != "history_reset") throw error
                // Keep the offline copy until the replacement page succeeds.
                direction = Direction.LATEST
                cursor = null
                rpc.messages(profile, id, null)
            }
            when (direction) {
                Direction.OLDER -> require(page.after == cursor?.second)
                Direction.NEWER -> require(page.before == cursor?.second)
                Direction.LATEST -> Unit
            }
            cache.applyPage(profile, id, page, direction, now())
            if (direction != Direction.NEWER || !page.hasNewer) break
            require(page.messages.isNotEmpty() && page.after != cursor?.second)
            cursor = "after" to page.after
        }
        return true
    }
}
