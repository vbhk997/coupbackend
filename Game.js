const { ROLES, ACTIONS, COUNTER_ACTIONS, GAME_STATES, TURN_STATES } = require('./shared/constants');

class Game {
    constructor(roomCode, io) {
        this.roomCode = roomCode;
        this.io = io;

        this.players = [];
        this.gameState = GAME_STATES.LOBBY;

        this.deck = [];
        this.playerStates = {};
        this.turnIndex = 0;

        this.currentTurnState = null;
        this.pendingAction = null;
        // pendingAction format:
        // { type: ACTIONS.TAX, player: socketId, target: socketId, roleClaimed: ROLES.DUKE }

        this.passVotes = new Set(); // Who has passed on challenging/blocking
        this.actionHistory = [];
    }

    // --- LOBBY AND SETUP ---

    addPlayer(socket, playerName) {
        let name = playerName.trim();
        if (this.players.some(p => p.name === name)) {
            name = `${name}_${Math.floor(Math.random() * 1000)}`;
        }
        const player = { id: socket.id, name, socket };
        this.players.push(player);
        socket.join(this.roomCode);
        this.setupSocketListeners(socket);
        this.broadcastState();
    }

    removePlayer(socketId) {
        this.players = this.players.filter(p => p.id !== socketId);
        if (this.gameState === GAME_STATES.PLAYING) {
            if (this.playerStates[socketId]) {
                this.playerStates[socketId].influence.forEach(c => c.isRevealed = true);
                this.logEvent(`${this.getPlayerName(socketId)} disconnected and forfeited.`);
                this.checkWinCondition();
            }
        }
        this.broadcastState();
    }

    startGame() {
        this.gameState = GAME_STATES.PLAYING;
        this.buildDeck();
        this.shuffleDeck();

        this.players.forEach(p => {
            this.playerStates[p.id] = {
                name: p.name,
                coins: 2,
                influence: [
                    { role: this.deck.pop(), isRevealed: false },
                    { role: this.deck.pop(), isRevealed: false }
                ]
            };
        });

        this.turnIndex = Math.floor(Math.random() * this.players.length);
        this.currentTurnState = TURN_STATES.WAITING_FOR_ACTION;

        this.logEvent(`Game started. It is ${this.getCurrentPlayer().name}'s turn.`);
        this.broadcastState();
    }

    buildDeck() {
        this.deck = [];
        const roles = Object.values(ROLES);
        for (const role of roles) {
            for (let i = 0; i < 3; i++) {
                this.deck.push(role);
            }
        }
    }

    shuffleDeck() {
        for (let i = this.deck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [this.deck[i], this.deck[j]] = [this.deck[j], this.deck[i]];
        }
    }

    // --- CORE GAME LOOP & ACTION RESOLUTION ---

    setupSocketListeners(socket) {
        socket.on('start_game', () => {
            if (this.gameState === GAME_STATES.LOBBY && this.players.length >= 2) {
                this.startGame();
            }
        });

        socket.on('take_action', (data) => this.handleAction(socket.id, data));
        socket.on('pass', () => this.handlePass(socket.id));
        socket.on('challenge', () => this.handleChallenge(socket.id));
        socket.on('block', (data) => this.handleBlock(socket.id, data));
        socket.on('reveal_card', (data) => this.handleReveal(socket.id, data));
        socket.on('exchange_cards', (data) => this.handleExchange(socket.id, data));
        socket.on('restart_game', () => {
            if (this.gameState === GAME_STATES.GAME_OVER) {
                this.actionHistory = [];
                this.passVotes.clear();
                this.pendingAction = null;
                this.startGame();
            }
        });
    }

    getCurrentPlayer() {
        return this.players[this.turnIndex];
    }

    getPlayerName(socketId) {
        return this.playerStates[socketId] ? this.playerStates[socketId].name : 'Unknown';
    }

    nextTurn() {
        this.currentTurnState = TURN_STATES.WAITING_FOR_ACTION;
        this.pendingAction = null;
        this.passVotes.clear();

        // Find next player who is still alive
        do {
            this.turnIndex = (this.turnIndex + 1) % this.players.length;
        } while (this.isEliminated(this.players[this.turnIndex].id));

        this.logEvent(`It is ${this.getCurrentPlayer().name}'s turn.`);
        this.broadcastState();
    }

    isEliminated(socketId) {
        return this.playerStates[socketId].influence.every(card => card.isRevealed);
    }

    checkWinCondition() {
        const alivePlayers = this.players.filter(p => !this.isEliminated(p.id));
        if (alivePlayers.length === 1) {
            this.gameState = GAME_STATES.GAME_OVER;
            this.logEvent(`${alivePlayers[0].name} has won the game!`);
            this.broadcastState();
        }
    }

    handleAction(socketId, { actionType, targetId }) {
        if (this.currentTurnState !== TURN_STATES.WAITING_FOR_ACTION) return;
        if (socketId !== this.getCurrentPlayer().id) return;

        const state = this.playerStates[socketId];

        if (state.coins >= 10 && actionType !== ACTIONS.COUP) {
            // Must coup!
            // Emit an error or just ignore
            return;
        }

        this.pendingAction = {
            type: actionType,
            player: socketId,
            target: targetId,
            roleClaimed: this.getRoleClaimedByAction(actionType) // e.g. Tax -> Duke, null for Income
        };

        const targetName = targetId ? this.getPlayerName(targetId) : '';
        let msg = `${this.getPlayerName(socketId)} chose ${actionType}`;
        if (targetName) msg += ` on ${targetName}.`;
        this.logEvent(msg);

        // Some actions resolve immediately
        if (actionType === ACTIONS.INCOME) {
            state.coins += 1;
            this.logEvent(`${this.getPlayerName(socketId)} gained 1 coin.`);
            this.nextTurn();
        } else if (actionType === ACTIONS.COUP) {
            if (state.coins >= 7) {
                state.coins -= 7;
                this.currentTurnState = TURN_STATES.WAITING_FOR_REVEAL;
                this.pendingAction.playerToReveal = targetId;
                this.logEvent(`${this.getPlayerName(socketId)} launched a Coup against ${this.getPlayerName(targetId)}!`);
                this.broadcastState();
            }
        } else if (actionType === ACTIONS.ASSASSINATE) {
            if (state.coins >= 3) {
                state.coins -= 3;
                this.passVotes.clear();
                this.currentTurnState = TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK;
                this.broadcastState();
            } else {
                return; // Can't afford
            }
        } else {
            // Wait for challenge / block
            this.passVotes.clear();
            this.currentTurnState = TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK;
            this.broadcastState();
        }
    }

    getRoleClaimedByAction(actionType) {
        switch (actionType) {
            case ACTIONS.TAX: return ROLES.DUKE;
            case ACTIONS.ASSASSINATE: return ROLES.ASSASSIN;
            case ACTIONS.STEAL: return ROLES.CAPTAIN;
            case ACTIONS.EXCHANGE: return ROLES.AMBASSADOR;
            case COUNTER_ACTIONS.BLOCK_FOREIGN_AID: return ROLES.DUKE;
            case COUNTER_ACTIONS.BLOCK_ASSASSINATION: return ROLES.CONTESSA;
            // Blocking steal can be Captain or Ambassador, we handle that specially
            default: return null;
        }
    }

    getEligibleResponders() {
        if (!this.pendingAction) return [];
        const eligible = [];
        if (this.currentTurnState === TURN_STATES.WAITING_FOR_BLOCK_RESPONSE) {
            if (!this.isEliminated(this.pendingAction.player)) {
                eligible.push(this.pendingAction.player);
            }
        } else if (this.currentTurnState === TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK) {
            if (this.pendingAction.target) {
                if (!this.isEliminated(this.pendingAction.target)) {
                    eligible.push(this.pendingAction.target);
                }
            } else {
                this.players.forEach(p => {
                    if (p.id !== this.pendingAction.player && !this.isEliminated(p.id)) {
                        eligible.push(p.id);
                    }
                });
            }
        }
        return eligible;
    }

    handlePass(socketId) {
        if (this.currentTurnState !== TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK && this.currentTurnState !== TURN_STATES.WAITING_FOR_BLOCK_RESPONSE) return;

        const eligible = this.getEligibleResponders();
        if (!eligible.includes(socketId)) return;

        this.passVotes.add(socketId);
        this.logEvent(`${this.getPlayerName(socketId)} passed.`);

        if (this.passVotes.size >= eligible.length) {
            if (this.currentTurnState === TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK) {
                this.resolveAction();
            } else {
                this.logEvent(`The block was successful. Action prevented.`);
                this.nextTurn();
            }
        } else {
            this.broadcastState();
        }
    }

    handleChallenge(socketId) {
        const prevState = this.currentTurnState;
        if (prevState === TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK || prevState === TURN_STATES.WAITING_FOR_BLOCK_RESPONSE) {

            const eligible = this.getEligibleResponders();
            if (!eligible.includes(socketId)) return;

            let challengedId;
            let roleClaimed;

            if (prevState === TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK) {
                // Challenging the original action
                if (!this.pendingAction.roleClaimed) return; // Can't challenge income/coup/foreign aid
                challengedId = this.pendingAction.player;
                roleClaimed = this.pendingAction.roleClaimed;
            } else {
                // Challenging the block
                challengedId = this.pendingAction.blocker;
                roleClaimed = this.pendingAction.blockRoleClaimed;
            }

            this.logEvent(`${this.getPlayerName(socketId)} challenged ${this.getPlayerName(challengedId)}'s claim of ${roleClaimed}!`);

            const challengedState = this.playerStates[challengedId];
            const hasRoleIndex = challengedState.influence.findIndex(c => !c.isRevealed && c.role === roleClaimed);

            if (hasRoleIndex !== -1) {
                // Challenge FAILED. Challenged person had the card.
                this.logEvent(`${this.getPlayerName(challengedId)} reveals ${roleClaimed}. Challenge fails!`);

                // 1. Challenged player gets a new card
                const revealedCard = challengedState.influence[hasRoleIndex];
                this.deck.push(revealedCard.role);
                this.shuffleDeck();
                revealedCard.role = this.deck.pop(); // Swap for a new card secretly
                this.logEvent(`${this.getPlayerName(challengedId)} shuffles their ${roleClaimed} into the deck and draws a new card.`);

                // 2. Challenger loses an influence
                this.logEvent(`${this.getPlayerName(socketId)} loses an influence.`);
                this.currentTurnState = TURN_STATES.WAITING_FOR_REVEAL;
                this.pendingAction.playerToReveal = socketId;

                // 3. Mark the winner so we know what to do after reveal
                this.pendingAction.challengeWinner = challengedId;
                this.pendingAction.challengeLoser = socketId;
                this.pendingAction.originalState = prevState; // Correctly capture what we were doing
                this.pendingAction.bluffCaught = false;

            } else {
                // Challenge SUCCEEDED. Challenged person lied.
                this.logEvent(`${this.getPlayerName(challengedId)} was caught bluffing!`);

                // Challenged player loses an influence
                this.currentTurnState = TURN_STATES.WAITING_FOR_REVEAL;
                this.pendingAction.playerToReveal = challengedId;

                this.pendingAction.challengeWinner = socketId;
                this.pendingAction.challengeLoser = challengedId;
                // Since bluff was caught, the action/block fails entirely.
                this.pendingAction.bluffCaught = true;
                this.pendingAction.originalState = prevState; // Crucial fix for handleReveal
            }

            this.broadcastState();
        }
    }

    handleBlock(socketId, { blockRole }) {
        if (this.currentTurnState !== TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK) return;

        const eligible = this.getEligibleResponders();
        if (!eligible.includes(socketId)) return;

        this.logEvent(`${this.getPlayerName(socketId)} blocks ${this.pendingAction.type} claiming ${blockRole}!`);

        // Action is now blocked. The blocK itself can be challenged.
        this.pendingAction.blocker = socketId;
        this.pendingAction.blockRoleClaimed = blockRole;

        // Reset passes for the block challenge phase
        this.passVotes.clear();
        this.currentTurnState = TURN_STATES.WAITING_FOR_BLOCK_RESPONSE;

        this.broadcastState();
    }

    handleReveal(socketId, { cardIndex }) {
        if (this.currentTurnState !== TURN_STATES.WAITING_FOR_REVEAL) return;
        if (socketId !== this.pendingAction.playerToReveal) return;

        const card = this.playerStates[socketId].influence[cardIndex];
        if (!card.isRevealed) {
            card.isRevealed = true;
            this.logEvent(`${this.getPlayerName(socketId)} revealed ${card.role}.`);
            this.checkWinCondition();
            this.broadcastState(); // Broadcast the reveal immediately

            if (this.gameState === GAME_STATES.GAME_OVER) return;

            // Cache and clear challenge state to prevent infinite challenge-reveal loops
            const wasChallenge = this.pendingAction.challengeWinner;
            const originalState = this.pendingAction.originalState;
            const bluffCaught = this.pendingAction.bluffCaught;

            delete this.pendingAction.challengeWinner;
            delete this.pendingAction.challengeLoser;
            delete this.pendingAction.bluffCaught;
            delete this.pendingAction.originalState;

            // Are we revealing because of a challenge or because of an action (Assassination/Coup)?
            if (wasChallenge) {
                // If the target lost this challenge, set a flag to avoid penalizing them twice (user House Rule constraint)
                if (socketId === this.pendingAction.target) {
                    this.pendingAction.targetAlreadyPenalized = true;
                }

                // This was a challenge!
                if (originalState === TURN_STATES.WAITING_FOR_CHALLENGE_OR_BLOCK) {
                    // It was a challenge on the ORIGINAL ACTION
                    if (bluffCaught) {
                        // Actor lied. Action fails. Turn over.
                        this.logEvent(`Action ${this.pendingAction.type} fails due to bluff.`);
                        this.nextTurn();
                    } else {
                        // Actor told truth. Action succeeds.
                        this.resolveAction();
                    }
                } else if (originalState === TURN_STATES.WAITING_FOR_BLOCK_RESPONSE) {
                    // It was a challenge on a BLOCK
                    if (bluffCaught) {
                        // Blocker lied. Block fails. Action proceeds!
                        this.logEvent(`Block fails due to bluff. Action proceeds.`);
                        this.resolveAction();
                    } else {
                        // Blocker told truth. Block succeeds. Action fails.
                        this.logEvent(`Block succeeds. Action prevented.`);
                        this.nextTurn();
                    }
                }
            } else {
                // This was just an Assassination or Coup resolving normally.
                // The target lost an influence. Turn is over.
                this.nextTurn();
            }
        }
    }

    handleExchange(socketId, { keepIndices }) {
        if (this.currentTurnState !== TURN_STATES.WAITING_FOR_EXCHANGE) return;
        if (socketId !== this.pendingAction.player) return;

        const state = this.playerStates[socketId];

        // Player has their hand (with up to 2 unrevealed cards) + 2 exchangeOptions
        const allOptions = [
            ...state.influence.map(c => c.role), // current hand (we'll overwrite these)
            ...state.exchangeOptions // 2 new cards
        ];

        // Gather the roles they want to keep
        const keptRoles = keepIndices.map(idx => allOptions[idx]);

        // The remaining go back to the deck
        const returnedRoles = allOptions.filter((_, idx) => !keepIndices.includes(idx));

        let keepIdx = 0;
        state.influence.forEach(card => {
            if (!card.isRevealed) {
                card.role = keptRoles[keepIdx] || card.role; // fallback just in case
                keepIdx++;
            }
        });

        this.deck.push(...returnedRoles);
        this.shuffleDeck(); // Shuffle immediately so next draws are totally random

        state.exchangeOptions = null; // Clear options
        this.logEvent(`${this.getPlayerName(socketId)} exchanged cards.`);
        this.nextTurn();
    }

    resolveAction() {
        const action = this.pendingAction;
        const actorState = this.playerStates[action.player];

        // Simplistic resolution, will need more complex branches (blocks etc)
        if (action.type === ACTIONS.FOREIGN_AID) {
            actorState.coins += 2;
        } else if (action.type === ACTIONS.TAX) {
            actorState.coins += 3;
        } else if (action.type === ACTIONS.ASSASSINATE) {
            // Coins were already deducted in handleAction
            if (this.pendingAction.targetAlreadyPenalized) {
                this.logEvent(`Assassination succeeds, but target already lost a card!`);
                this.nextTurn();
                return;
            }

            this.currentTurnState = TURN_STATES.WAITING_FOR_REVEAL;
            this.pendingAction.playerToReveal = action.target;
            this.broadcastState();
            return;
        } else if (action.type === ACTIONS.STEAL) {
            const targetState = this.playerStates[action.target];
            const stealAmount = Math.min(2, targetState.coins);
            targetState.coins -= stealAmount;
            actorState.coins += stealAmount;
        } else if (action.type === ACTIONS.EXCHANGE) {
            // Count how many unrevealed cards the player has
            const unrevealedIndices = [];
            actorState.influence.forEach((card, idx) => {
                if (!card.isRevealed) unrevealedIndices.push(idx);
            });

            // Remember their old roles to put them back in the deck
            const oldRolesToReturn = unrevealedIndices.map(idx => actorState.influence[idx].role);

            // Put those roles back into the deck
            this.deck.push(...oldRolesToReturn);

            // Shuffle thoroughly
            this.shuffleDeck();

            // Draw new completely random cards for those slots
            unrevealedIndices.forEach(idx => {
                actorState.influence[idx].role = this.deck.pop();
            });

            this.logEvent(`${this.getPlayerName(action.player)} exchanged their hand for random new cards.`);
            this.nextTurn();
            this.broadcastState();
            return;
        }

        this.nextTurn();
    }

    getSanitizedState(socketId) {
        const sanitizedPlayerStates = {};
        for (const [id, state] of Object.entries(this.playerStates)) {
            sanitizedPlayerStates[id] = {
                name: state.name,
                coins: state.coins,
                influence: state.influence.map(card => ({
                    role: (card.isRevealed || id === socketId) ? card.role : 'UNKNOWN',
                    isRevealed: card.isRevealed
                }))
            };
            // Send exchange options only to the player exchanging
            if (id === socketId && state.exchangeOptions) {
                sanitizedPlayerStates[id].exchangeOptions = state.exchangeOptions;
            }
        }

        return {
            roomCode: this.roomCode,
            gameState: this.gameState,
            currentTurnState: this.currentTurnState,
            currentPlayerId: this.players[this.turnIndex] ? this.players[this.turnIndex].id : null,
            players: this.players.map(p => ({ id: p.id, name: p.name })),
            playerStates: sanitizedPlayerStates,
            actionHistory: this.actionHistory.slice(-10),
            pendingAction: this.pendingAction, // Inform frontend of current action context
            passVotes: Array.from(this.passVotes) // Tell frontend who has already passed
        };
    }

    broadcastState() {
        this.players.forEach(p => {
            p.socket.emit('game_state_update', this.getSanitizedState(p.id));
        });
    }

    logEvent(message) {
        this.actionHistory.push(message);
    }
}

module.exports = Game;
