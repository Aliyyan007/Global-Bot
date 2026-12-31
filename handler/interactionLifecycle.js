const { MessageFlags, MessageFlagsBitField, MessagePayload } = require('discord.js')

const ACK_DEADLINE_MS = Number(process.env.INTERACTION_ACK_DEADLINE_MS || 2300)

function stripEphemeralFlag(flags) {
    if (flags === undefined) return undefined
    const bitfield = new MessageFlagsBitField(flags)
    bitfield.remove(MessageFlags.Ephemeral)
    return bitfield.bitfield || undefined
}

function toEditOptions(options, { stripMessageTarget = true } = {}) {
    if (typeof options === 'string') return { content: options }
    if (!options || typeof options !== 'object' || options instanceof MessagePayload) return options

    const { ephemeral, fetchReply, withResponse, message, ...editOptions } = options
    if (!stripMessageTarget && message !== undefined) editOptions.message = message
    const flags = stripEphemeralFlag(editOptions.flags)
    if (flags === undefined) delete editOptions.flags
    else editOptions.flags = flags
    return editOptions
}

function toFollowUpOptions(options) {
    if (typeof options === 'string') return { content: options }
    if (!options || typeof options !== 'object' || options instanceof MessagePayload) return options

    const { ephemeral, fetchReply, withResponse, ...followUpOptions } = options
    if (ephemeral) {
        const flags = new MessageFlagsBitField(followUpOptions.flags)
        flags.add(MessageFlags.Ephemeral)
        followUpOptions.flags = flags.bitfield
    }
    return followUpOptions
}

function getInteractionLabel(interaction) {
    return interaction.commandName || interaction.customId || `type-${interaction.type}`
}

/**
 * Adds a deadline guard and response-method compatibility layer to an interaction.
 *
 * Discord permanently expires the initial interaction callback after three seconds.
 * Several handlers perform database or shard work before their first reply; when that
 * work crosses the deadline every later response is rejected as "Unknown interaction".
 * The guard acknowledges slow interactions ephemerally before the deadline and adapts
 * later reply/update calls to the acknowledgement that was actually sent.
 */
function installInteractionLifecycleGuard(interaction) {
    if (interaction._lifecycleGuard) return interaction._lifecycleGuard
    if (!interaction.isRepliable?.() && !interaction.isAutocomplete?.()) return null

    const state = {
        ackType: null,
        fallbackAck: false,
        acknowledgedAt: null,
        timer: null
    }
    interaction._lifecycleGuard = state

    const original = {
        reply: interaction.reply?.bind(interaction),
        deferReply: interaction.deferReply?.bind(interaction),
        editReply: interaction.editReply?.bind(interaction),
        followUp: interaction.followUp?.bind(interaction),
        update: interaction.update?.bind(interaction),
        deferUpdate: interaction.deferUpdate?.bind(interaction),
        showModal: interaction.showModal?.bind(interaction),
        respond: interaction.respond?.bind(interaction)
    }

    const clearAckTimer = () => {
        if (state.timer) clearTimeout(state.timer)
        state.timer = null
    }

    const callOriginal = async (method, callback) => {
        try {
            return await callback()
        } catch (error) {
            if (!error._interactionResponseLogged) {
                error._interactionResponseLogged = true
                console.error(`[Interaction] ${method} failed for ${getInteractionLabel(interaction)}: code=${error?.code || '?'} message=${error?.message || error} guild=${interaction.guildId || 'dm'} user=${interaction.user?.id || '?'}`)
            }
            throw error
        }
    }

    const markPending = (ackType) => {
        if (!state.ackType) state.ackType = ackType
        clearAckTimer()
    }

    const markAcknowledged = (ackType) => {
        if (!state.ackType) state.ackType = ackType
        state.acknowledgedAt = Date.now()
        clearAckTimer()
    }

    if (original.deferReply) {
        interaction.deferReply = async (options = {}) => {
            if (interaction.deferred || interaction.replied) return undefined
            markPending('reply')
            const result = await callOriginal('deferReply', () => original.deferReply(options))
            markAcknowledged('reply')
            return result
        }
    }

    if (original.deferUpdate) {
        interaction.deferUpdate = async (options = {}) => {
            if (interaction.deferred || interaction.replied) return undefined
            markPending('update')
            const result = await callOriginal('deferUpdate', () => original.deferUpdate(options))
            markAcknowledged('update')
            return result
        }
    }

    if (original.reply) {
        interaction.reply = async (options) => {
            if (!interaction.deferred && !interaction.replied) {
                markPending('reply')
                const result = await callOriginal('reply', () => original.reply(options))
                markAcknowledged('reply')
                return result
            }
            if (state.ackType === 'update') return interaction.followUp(toFollowUpOptions(options))
            return interaction.editReply(toEditOptions(options))
        }
    }

    if (original.update) {
        interaction.update = async (options) => {
            if (interaction.deferred || interaction.replied) {
                return interaction.editReply(toEditOptions(options))
            }
            markPending('update')
            const result = await callOriginal('update', () => original.update(options))
            markAcknowledged('update')
            return result
        }
    }

    if (original.editReply) {
        interaction.editReply = async (options) => {
            if (!interaction.deferred && !interaction.replied && (typeof options === 'string' || options?.message === undefined)) {
                return interaction.reply(options)
            }
            const result = await callOriginal('editReply', () => original.editReply(toEditOptions(options, { stripMessageTarget: false })))
            if (!state.ackType) markAcknowledged('reply')
            return result
        }
    }

    if (original.followUp) {
        interaction.followUp = async (options) => {
            return callOriginal('followUp', () => original.followUp(options))
        }
    }

    if (original.showModal) {
        interaction.showModal = async (options) => {
            markPending('modal')
            const result = await callOriginal('showModal', () => original.showModal(options))
            markAcknowledged('modal')
            return result
        }
    }

    if (original.respond) {
        interaction.respond = async (options) => {
            markPending('autocomplete')
            const result = await callOriginal('respond', () => original.respond(options))
            markAcknowledged('autocomplete')
            return result
        }
    }

    state.timer = setTimeout(async () => {
        state.timer = null
        if (interaction.replied || interaction.deferred || state.ackType) return

        const label = getInteractionLabel(interaction)
        try {
            if (interaction.isAutocomplete?.()) {
                console.warn(`[Interaction] Autocomplete deadline reached for ${label}; returning empty choices`)
                await interaction.respond([]).catch(() => null)
                return
            }

            if (!interaction.isRepliable?.()) return
            state.fallbackAck = true
            if (interaction.isMessageComponent?.()) {
                console.warn(`[Interaction] ACK deadline reached for ${label}; deferring component update guild=${interaction.guildId || 'dm'} user=${interaction.user?.id || '?'} type=${interaction.type}`)
                await interaction.deferUpdate()
            } else {
                console.warn(`[Interaction] ACK deadline reached for ${label}; using ephemeral fallback acknowledgement guild=${interaction.guildId || 'dm'} user=${interaction.user?.id || '?'} type=${interaction.type}`)
                await interaction.deferReply({ flags: MessageFlags.Ephemeral })
            }
        } catch (error) {
            console.error(`[Interaction] Fallback acknowledgement failed for ${label}: code=${error?.code || '?'} message=${error?.message || error}`)
        }
    }, ACK_DEADLINE_MS)

    return state
}

module.exports = {
    installInteractionLifecycleGuard,
    toEditOptions,
    toFollowUpOptions
}
