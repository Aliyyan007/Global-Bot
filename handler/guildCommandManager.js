/**
 * Guild Command Manager
 * Handles registration of global and guild-specific commands with deduplication.
 *
 * Discord's daily command-registration quota applies to command creates
 * (200 creates/day per guild scope), not to updates or deletes. Bulk overwrite
 * is safe when used only after a definition diff: existing commands with the
 * same type and name are overwritten in place, while genuinely new commands
 * count against the create quota.
 */
class GuildCommandManager {
    constructor(client) {
        this.client = client
        this.createLimits = new Map()
        this.MAX_COMMAND_CREATES_PER_DAY = 200
        this.CREATE_LIMIT_WINDOW = 86400000
        this.DELAY_BETWEEN_GUILDS = 1000
        this.UNCHANGED_GUILD_DELAY = 150
        this.MAX_RETRIES = 3
    }

    getCreateLimitState(scopeId) {
        const now = Date.now()
        let state = this.createLimits.get(scopeId)
        if (!state || now >= state.resetAt) {
            state = { count: 0, resetAt: now + this.CREATE_LIMIT_WINDOW }
            this.createLimits.set(scopeId, state)
        }
        return state
    }

    checkCreateRateLimit(scopeId, needed = 1) {
        if (needed <= 0) return true
        const state = this.getCreateLimitState(scopeId)
        const remaining = this.MAX_COMMAND_CREATES_PER_DAY - state.count
        if (remaining < needed) {
            const hoursUntilReset = Math.ceil((state.resetAt - Date.now()) / 3600000)
            console.warn(`[GuildCommandManager] ⚠️  Command create quota insufficient for ${scopeId}: need ${needed}, have ${remaining}; resets in ~${hoursUntilReset}h`)
            return false
        }
        return true
    }

    incrementCreateRateLimit(scopeId, amount = 1) {
        if (amount > 0) this.getCreateLimitState(scopeId).count += amount
    }

    handleCreateQuotaError(scopeId, error) {
        if (error?.code === 30034 || error?.rawError?.code === 30034) {
            this.getCreateLimitState(scopeId).count = this.MAX_COMMAND_CREATES_PER_DAY
            return true
        }
        return false
    }

    commandKey(command) {
        return `${command.type || 1}:${command.name}`
    }

    /**
     * Compare command collections using discord.js' native deep equality logic.
     * Returns: { toCreate: [], toUpdate: [], toDelete: [], unchanged: [] }
     */
    compareCommandDefinitions(existingCommands, desiredCommands) {
        const result = {
            toCreate: [],
            toUpdate: [],
            toDelete: [],
            unchanged: []
        }

        const existingMap = new Map(existingCommands.map(cmd => [this.commandKey(cmd), cmd]))
        const desiredMap = new Map(desiredCommands.map(cmd => [this.commandKey(cmd), cmd]))

        for (const [key, desiredCmd] of desiredMap) {
            const existing = existingMap.get(key)

            if (!existing) {
                result.toCreate.push(desiredCmd)
                continue
            }

            // dmPermission is always null on guild-scoped commands in Discord's API,
            // while local definitions commonly carry false. Including it makes every
            // guild command look changed on every boot and re-burns registration quota.
            const comparableDesired = Object.fromEntries(
                Object.entries(desiredCmd).filter(([, value]) => value !== undefined)
            )
            if (existing.guildId) {
                delete comparableDesired.dmPermission
                if (!existing.nameLocalizations) delete comparableDesired.nameLocalizations
                if (!existing.descriptionLocalizations) delete comparableDesired.descriptionLocalizations
            }

            // Discord fills installation/context fields with application defaults when
            // a definition omits them. Treat those server defaults as unchanged;
            // otherwise every global command looks dirty on every boot.
            if (comparableDesired.integrationTypes === undefined && comparableDesired.integration_types === undefined && Array.isArray(existing.integrationTypes)) {
                comparableDesired.integrationTypes = existing.integrationTypes
            }
            if (comparableDesired.contexts === undefined && Array.isArray(existing.contexts)) {
                comparableDesired.contexts = existing.contexts
            }

            if (!existing.equals(comparableDesired)) {
                result.toUpdate.push({ id: existing.id, data: desiredCmd })
            } else {
                result.unchanged.push(desiredCmd.name)
            }
        }

        for (const [key, existingCmd] of existingMap) {
            if (!desiredMap.has(key)) result.toDelete.push(existingCmd.id)
        }

        return result
    }

    async compareCommands(guild, desiredCommands) {
        try {
            const existingCommands = await guild.commands.fetch()
            return this.compareCommandDefinitions(existingCommands, desiredCommands)
        } catch (error) {
            console.error(`[GuildCommandManager] Error comparing commands for guild ${guild.id}:`, error)
            return { toCreate: [], toUpdate: [], toDelete: [], unchanged: [] }
        }
    }

    /**
     * Synchronize global commands. A bulk overwrite is issued only when the
     * diff is non-empty, avoiding unnecessary command-version churn on boot.
     */
    async syncGlobalCommands(commands) {
        try {
            if (!commands.length) return { success: false, reason: 'empty_desired_commands' }
            const existingCommands = await this.client.application.commands.fetch()
            const comparison = this.compareCommandDefinitions(existingCommands, commands)
            const totalOpsNeeded = comparison.toCreate.length + comparison.toUpdate.length + comparison.toDelete.length

            console.log(`[GuildCommandManager] Global commands — create: ${comparison.toCreate.length}, update: ${comparison.toUpdate.length}, delete: ${comparison.toDelete.length}, unchanged: ${comparison.unchanged.length}`)

            if (totalOpsNeeded === 0) {
                return { success: true, reason: 'up_to_date', operations: 0 }
            }

            if (!this.checkCreateRateLimit('global', comparison.toCreate.length)) {
                return { success: false, reason: 'create_rate_limit', needed: comparison.toCreate.length }
            }

            await this.client.application.commands.set(commands)
            this.incrementCreateRateLimit('global', comparison.toCreate.length)
            console.log(`[GuildCommandManager] ✅ Synchronized ${commands.length} global commands (${totalOpsNeeded} changed)`)

            return {
                success: true,
                operations: totalOpsNeeded,
                created: comparison.toCreate.length,
                updated: comparison.toUpdate.length,
                deleted: comparison.toDelete.length
            }
        } catch (error) {
            this.handleCreateQuotaError('global', error)
            console.error('[GuildCommandManager] Error synchronizing global commands:', error)
            return { success: false, reason: 'error', error: error.message }
        }
    }

    /**
     * Register commands for one guild. The command set is overwritten only after
     * a diff shows drift, so unchanged guilds cost one harmless fetch and no writes.
     */
    async registerGuildCommands(guild, commands, retryCount = 0) {
        const guildId = guild.id

        try {
            if (!commands.length) return { success: false, reason: 'empty_desired_commands' }
            const comparison = await this.compareCommands(guild, commands)
            const totalOpsNeeded = comparison.toCreate.length + comparison.toUpdate.length + comparison.toDelete.length

            console.log(`[GuildCommandManager] Guild: ${guild.name} (${guildId}) — create: ${comparison.toCreate.length}, update: ${comparison.toUpdate.length}, delete: ${comparison.toDelete.length}, unchanged: ${comparison.unchanged.length}`)

            if (totalOpsNeeded === 0) {
                return { success: true, reason: 'up_to_date', operations: 0 }
            }

            if (!this.checkCreateRateLimit(guildId, comparison.toCreate.length)) {
                return { success: false, reason: 'create_rate_limit', needed: comparison.toCreate.length }
            }

            await guild.commands.set(commands)
            this.incrementCreateRateLimit(guildId, comparison.toCreate.length)
            console.log(`[GuildCommandManager] ✅ Synchronized ${commands.length} commands for ${guild.name} (${totalOpsNeeded} changed)`)

            return {
                success: true,
                operations: totalOpsNeeded,
                created: comparison.toCreate.length,
                updated: comparison.toUpdate.length,
                deleted: comparison.toDelete.length
            }
        } catch (error) {
            this.handleCreateQuotaError(guildId, error)
            console.error(`[GuildCommandManager] Error registering commands for guild ${guildId}:`, error)

            if (retryCount < this.MAX_RETRIES && (error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT')) {
                console.warn(`[GuildCommandManager] Network error, retrying (${retryCount + 1}/${this.MAX_RETRIES})...`)
                await new Promise(resolve => setTimeout(resolve, 3000 * (retryCount + 1)))
                return this.registerGuildCommands(guild, commands, retryCount + 1)
            }

            return { success: false, reason: 'error', error: error.message }
        }
    }

    /**
     * Register commands for all guilds on startup.
     */
    async registerAllGuilds(guildCommands) {
        const guildCount = this.client.guilds.cache.size
        console.log(`[GuildCommandManager] 🚀 Starting guild command registration for ${guildCount} guilds...`)
        console.log(`[GuildCommandManager] 💡 Using diff detection - only writing guilds that need updates\n`)

        const results = {
            success: 0,
            failed: 0,
            skipped: 0,
            alreadySynced: 0,
            totalOperations: 0,
            errors: []
        }

        let processedCount = 0
        for (const [, guild] of this.client.guilds.cache) {
            processedCount++
            console.log(`[GuildCommandManager] [${processedCount}/${guildCount}] Processing: ${guild.name}`)

            const result = await this.registerGuildCommands(guild, guildCommands)

            if (result.success) {
                results.success++
                results.totalOperations += result.operations || 0
                if (result.reason === 'up_to_date') results.alreadySynced++
            } else if (result.reason === 'create_rate_limit') {
                results.skipped++
                console.warn(`[GuildCommandManager] ⏭️  Skipped ${guild.name} - command create quota exhausted`)
            } else {
                results.failed++
                if (result.error) results.errors.push({ guild: guild.name, error: result.error })
            }

            if (processedCount < guildCount) {
                const delay = result.reason === 'up_to_date' ? this.UNCHANGED_GUILD_DELAY : this.DELAY_BETWEEN_GUILDS
                await new Promise(resolve => setTimeout(resolve, delay))
            }
        }

        console.log(`\n[GuildCommandManager] ═══════════════════════════════════════`)
        console.log(`[GuildCommandManager] 📊 Registration Summary:`)
        console.log(`[GuildCommandManager]   ✅ Success: ${results.success}`)
        console.log(`[GuildCommandManager]   📋 Already Synced: ${results.alreadySynced}`)
        console.log(`[GuildCommandManager]   ❌ Failed: ${results.failed}`)
        console.log(`[GuildCommandManager]   ⏭️  Skipped: ${results.skipped}`)
        console.log(`[GuildCommandManager]   📈 Changed commands: ${results.totalOperations}`)
        console.log(`[GuildCommandManager] ═══════════════════════════════════════\n`)

        if (results.errors.length > 0) {
            console.error(`[GuildCommandManager] ⚠️  Errors encountered:`)
            results.errors.forEach(e => console.error(`  - ${e.guild}: ${e.error}`))
        }

        return results
    }

    /**
     * Handle new guild join - register commands immediately.
     */
    async onGuildCreate(guild, guildCommands) {
        console.log(`[GuildCommandManager] 🆕 Bot joined new guild: ${guild.name} (${guild.id})`)
        await new Promise(resolve => setTimeout(resolve, 1000))
        const result = await this.registerGuildCommands(guild, guildCommands)

        if (result.success) {
            console.log(`[GuildCommandManager] ✅ Registered ${guildCommands.length} commands for new guild: ${guild.name}`)
        } else {
            console.error(`[GuildCommandManager] ❌ Failed to register commands for new guild: ${guild.name}`)
        }

        return result
    }
}

module.exports = GuildCommandManager
