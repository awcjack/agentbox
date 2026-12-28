package dev.agentbox.mobile

import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.Insert
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomDatabase
import androidx.room.Transaction
import androidx.room.Upsert

@Entity
data class Project(@PrimaryKey val name: String, val cursor: String? = null)

@Entity(primaryKeys = ["profile", "id"])
data class Conversation(
    val profile: String,
    val id: String,
    val name: String,
    val modifiedAt: String,
    val archived: Boolean,
    val pinned: Boolean,
    val version: String,
)

@Entity(primaryKeys = ["profile", "id"], foreignKeys = [ForeignKey(
    entity = Conversation::class, parentColumns = ["profile", "id"],
    childColumns = ["profile", "id"], onDelete = ForeignKey.CASCADE,
)])
data class Window(
    val profile: String, val id: String, val before: String, val after: String,
    val oldest: Long, val next: Long, val hasOlder: Boolean, val viewedAt: Long,
    val syncedVersion: String?, val textBytes: Long,
)

@Entity(primaryKeys = ["profile", "id", "entryId"], indices = [Index("profile", "id", "position")],
    foreignKeys = [ForeignKey(entity = Window::class, parentColumns = ["profile", "id"],
        childColumns = ["profile", "id"], onDelete = ForeignKey.CASCADE)])
data class CachedMessage(
    val profile: String, val id: String, val entryId: String, val position: Long,
    val role: String, val text: String,
)

data class Delta(val cursor: String, val reset: Boolean, val sessions: List<Conversation>, val deleted: List<String>)
data class Entry(val entryId: String, val role: String, val text: String)
data class Page(
    val before: String, val after: String, val hasOlder: Boolean, val hasNewer: Boolean,
    val messages: List<Entry>, val version: String,
)

enum class Direction { LATEST, OLDER, NEWER }

@Dao
abstract class Cache {
    @Query("SELECT name FROM Project ORDER BY name") abstract suspend fun projects(): List<String>
    @Query("SELECT cursor FROM Project WHERE name=:name") abstract suspend fun cursor(name: String): String?
    @Query("SELECT * FROM Conversation WHERE profile=:profile ORDER BY pinned DESC, modifiedAt DESC")
    abstract suspend fun sessions(profile: String): List<Conversation>
    @Query("SELECT * FROM Window WHERE profile=:profile AND id=:id")
    abstract suspend fun window(profile: String, id: String): Window?
    @Query("SELECT * FROM CachedMessage WHERE profile=:profile AND id=:id ORDER BY position")
    abstract suspend fun messages(profile: String, id: String): List<CachedMessage>
    @Query("DELETE FROM Window WHERE profile=:profile AND id=:id")
    abstract suspend fun evict(profile: String, id: String)
    @Query("DELETE FROM Conversation WHERE profile=:profile AND id=:id")
    abstract suspend fun remove(profile: String, id: String)
    @Query("DELETE FROM Project WHERE name=:name") protected abstract suspend fun removeProject(name: String)
    @Query("UPDATE Window SET viewedAt=:time WHERE profile=:profile AND id=:id")
    abstract suspend fun touch(profile: String, id: String, time: Long)
    @Upsert protected abstract suspend fun save(project: Project)
    @Upsert protected abstract suspend fun save(sessions: List<Conversation>)
    @Upsert protected abstract suspend fun save(window: Window)
    @Insert protected abstract suspend fun insert(messages: List<CachedMessage>)

    @Transaction
    open suspend fun replaceProjects(names: List<String>) {
        val previous = projects()
        for (name in previous - names.toSet()) {
            sessions(name).forEach { remove(name, it.id) }
            removeProject(name)
        }
        for (name in names - previous.toSet()) save(Project(name))
    }

    // A catalog reset replaces just this profile's membership, not the windows
    // of surviving sessions. Their prefix cursors still need server validation.
    @Transaction
    open suspend fun applyDelta(profile: String, delta: Delta) {
        require(delta.sessions.all { it.profile == profile })
        if (delta.reset) {
            val kept = delta.sessions.mapTo(mutableSetOf()) { it.id }
            sessions(profile).filterNot { it.id in kept }.forEach { remove(profile, it.id) }
        }
        for (id in delta.deleted) remove(profile, id)
        save(delta.sessions)
        save(Project(profile, delta.cursor))
    }

    // Negative positions let older pages prepend without renumbering the cache.
    // Both cursor boundaries and the entries commit together or not at all.
    @Transaction
    open suspend fun applyPage(profile: String, id: String, page: Page, direction: Direction, time: Long) {
        val old = window(profile, id)
        val count = page.messages.size.toLong()
        val start = when (direction) {
            Direction.LATEST -> { evict(profile, id); 0L }
            Direction.OLDER -> requireNotNull(old).oldest - count
            Direction.NEWER -> requireNotNull(old).next
        }
        val head = direction != Direction.NEWER
        val tail = direction != Direction.OLDER
        val previousBytes = if (direction == Direction.LATEST) 0L else requireNotNull(old).textBytes
        val bytes = previousBytes + page.messages.sumOf { it.text.toByteArray(Charsets.UTF_8).size.toLong() }
        save(Window(profile, id, if (head) page.before else old!!.before,
            if (tail) page.after else old!!.after, if (head) start else old!!.oldest,
            if (tail) start + count else old!!.next, if (head) page.hasOlder else old!!.hasOlder, time,
            // A partial catch-up must remain resumable even if the file doesn't change again.
            when {
                !tail -> old!!.syncedVersion
                page.hasNewer -> null
                else -> page.version
            }, bytes))
        insert(page.messages.mapIndexed { i, e -> CachedMessage(profile, id, e.entryId, start + i, e.role, e.text) })
    }

    // Local eviction never affects server history. A window owns its messages.
    @Query("""DELETE FROM Window WHERE EXISTS (
        SELECT 1 FROM Conversation c WHERE c.profile=Window.profile AND c.id=Window.id
        AND Window.viewedAt < CASE WHEN c.archived THEN :archivedCutoff ELSE :normalCutoff END)""")
    protected abstract suspend fun expire(archivedCutoff: Long, normalCutoff: Long)

    @Query("SELECT * FROM Window ORDER BY viewedAt DESC, profile, id")
    protected abstract suspend fun windowsByRecency(): List<Window>

    @Transaction
    open suspend fun prune(archivedCutoff: Long, normalCutoff: Long, budget: Long) {
        expire(archivedCutoff, normalCutoff)
        // Bound preview text, not SQLite's allocated file size. Evict whole
        // windows so no cursor can outlive a gap in its local transcript.
        var total = 0L
        for (window in windowsByRecency()) {
            total += window.textBytes
            if (total > budget) evict(window.profile, window.id)
        }
    }
}

@Database(entities = [Project::class, Conversation::class, Window::class, CachedMessage::class], version = 1)
abstract class ChatDatabase : RoomDatabase() {
    abstract fun cache(): Cache
}
