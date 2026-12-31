const { ShardingManager } = require('discord.js')
require('dotenv').config()

// Validate required environment variables
const requiredEnvVars = ['discordToken', 'mongoDB_SRV'];
const missingVars = requiredEnvVars.filter(v => !process.env[v]);
if (missingVars.length > 0) {
    console.error(`❌ Missing required environment variables: ${missingVars.join(', ')}`);
    console.error('Please check your .env file and ensure all required variables are set.');
    process.exit(1);
}

const config = require('./config/botconfig')
const { setupGlobalHandlers } = require('./handler/errorHandler')

const manager = new ShardingManager('./index.js', {
    token: process.env.discordToken,
    mode: "worker"
})

const shardsReady = []
// Resolves displayEmoji/displayCurrencyEmoji on a shard once its cache is ready.
// Idempotent — safe to run per-shard (covers shard respawns) and once globally.
const resolveEmojisEval = async (c) => {
    const timerId = setInterval(async () => {
        if (c.cache.ready) {
            clearInterval(timerId)
            
            await Promise.all([
                ...Array.from(c.cache.items.values()).map(async item => {
                    item.displayEmoji = await c.functions.getEmoji(c, item.emoji)
                }),
                ...Array.from(c.cache.achievements.values()).map(async achievement => {
                    achievement.displayEmoji = await c.functions.getEmoji(c, achievement.emoji)
                }),
                ...Array.from(c.cache.settings.values()).map(async settings => {
                    settings.displayCurrencyEmoji = await c.functions.getEmoji(c, settings.emojis.currency)
                }),
                ...Array.from(c.cache.quests.values()).map(async quest => {
                    quest.displayEmoji = await c.functions.getEmoji(c, quest.emoji)
                }),
                ...Array.from(c.cache.customRoles.values()).map(async customRole => {
                    if (customRole.icon) customRole.displayIcon = await c.functions.getEmoji(c, customRole.icon)
                })
            ]).catch(err => console.error('Error loading emojis:', err))
        }
    }, 1000)
}
manager.on('shardCreate', shard => {
    shard.on("ready", async () => {
        console.log(`Shard #${shard.id} started`)
        if (!shardsReady.includes(shard.id)) shardsReady.push(shard.id)
        // Resolve emojis on the shard that just came up (covers respawns)
        manager.broadcastEval(resolveEmojisEval, { shard: shard.id })
        if (shardsReady.length === manager.totalShards) {
            manager.broadcastEval(async (c) => {
                const timerId = setInterval(async () => {
                    if (c.cache.ready) {
                        clearInterval(timerId)
                        
                        // Use Promise.all instead of forEach to properly await async operations
                        await Promise.all([
                            ...Array.from(c.cache.items.values()).map(async item => {
                                item.displayEmoji = await c.functions.getEmoji(c, item.emoji)
                            }),
                            ...Array.from(c.cache.achievements.values()).map(async achievement => {
                                achievement.displayEmoji = await c.functions.getEmoji(c, achievement.emoji)
                            }),
                            ...Array.from(c.cache.settings.values()).map(async settings => {
                                settings.displayCurrencyEmoji = await c.functions.getEmoji(c, settings.emojis.currency)
                            }),
                            ...Array.from(c.cache.quests.values()).map(async quest => {
                                quest.displayEmoji = await c.functions.getEmoji(c, quest.emoji)
                            }),
                            ...Array.from(c.cache.customRoles.values()).map(async customRole => {
                                if (customRole.icon) customRole.displayIcon = await c.functions.getEmoji(c, customRole.icon)
                            })
                        ]).catch(err => console.error('Error loading emojis:', err))
                    }
                }, 1000)
            })
        }
    })
})

manager.spawn({ timeout: -1 }).then(shards => {
    require("./shard-modules/cron.js")(manager)
})

// Keep-alive HTTP server — platforms that run this as a "web service"
// (e.g. Render free tier) require an open port or the deploy is marked
// failed and restarted in a loop. Render injects PORT automatically;
// when unset (local runs, background-worker services) this is skipped.
if (process.env.PORT) {
    require('http').createServer(async (req, res) => {
        const shardStates = await Promise.all([...manager.shards.values()].map(async shard => {
            const base = {
                id: shard.id,
                ready: shard.ready,
                respawning: !shard.process && !shard.worker
            }
            if (!shard.process && !shard.worker) return { ...base, reachable: false }

            const evalPromise = shard.eval(c => ({
                clientReady: c.isReady(),
                gatewayPing: c.ws.ping,
                databaseState: c.db?.primaryConnection?.connection?.readyState ?? null,
                cacheReady: Boolean(c.cache?.ready)
            })).then(
                state => ({ ok: true, state }),
                error => ({ ok: false, error: error.message })
            )
            const timeoutPromise = new Promise(resolve => setTimeout(() => resolve({ ok: false, error: 'health eval timed out' }), 1500))
            const result = await Promise.race([evalPromise, timeoutPromise])
            if (!result.ok) return { ...base, reachable: false, error: result.error }
            return { ...base, reachable: true, ...result.state }
        }))

        const healthyShardCount = shardStates.filter(shard => shard.reachable && shard.clientReady && shard.databaseState === 1).length
        const allShardsHealthy = manager.shards.size > 0 && healthyShardCount === manager.shards.size
        const status = allShardsHealthy ? 'ok' : healthyShardCount > 0 ? 'degraded' : 'starting'
        const strictHealthCheck = req.url?.startsWith('/health')

        res.writeHead(strictHealthCheck && !allShardsHealthy ? 503 : 200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
            status,
            uptime: Math.floor(process.uptime()),
            shards: manager.shards.size,
            healthyShards: healthyShardCount,
            shardStates
        }))
    }).listen(process.env.PORT, () => {
        console.log(`[KeepAlive] HTTP health endpoint listening on :${process.env.PORT}`)
    })
}

// Setup centralized error handling for shard manager
setupGlobalHandlers({ ownerId: config.discord.ownerId })
