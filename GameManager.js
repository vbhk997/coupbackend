const Game = require('./Game');

class GameManager {
    constructor(io) {
        this.io = io;
        this.rooms = new Map(); // roomCode -> Game instance
        this.socketToRoom = new Map(); // socket.id -> roomCode
    }

    generateRoomCode() {
        return Math.random().toString(36).substring(2, 8).toUpperCase();
    }

    createRoom() {
        const roomCode = this.generateRoomCode();
        this.rooms.set(roomCode, new Game(roomCode, this.io));
        return roomCode;
    }

    joinRoom(socket, roomCode, playerName) {
        const game = this.rooms.get(roomCode);
        if (!game) {
            socket.emit('error', 'Room not found');
            return;
        }

        if (game.hasStarted) {
            socket.emit('error', 'Game has already started');
            return;
        }

        game.addPlayer(socket, playerName);
        this.socketToRoom.set(socket.id, roomCode);
    }

    handleDisconnect(socket) {
        const roomCode = this.socketToRoom.get(socket.id);
        if (roomCode) {
            const game = this.rooms.get(roomCode);
            if (game) {
                game.removePlayer(socket.id);
                if (game.players.length === 0) {
                    this.rooms.delete(roomCode); // Clean up empty room
                }
            }
            this.socketToRoom.delete(socket.id);
        }
    }
}

module.exports = GameManager;
