// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title EpochBook
/// @notice Locks the hash of each epoch's probe set before any probe is run, and records where the
///         full set is published after the epoch. Anyone can then check keccak256(file) == probeSetHash.
contract EpochBook is Ownable2Step {
    struct Epoch {
        bytes32 probeSetHash;
        bytes32 seed;        // public randomness fixed at opening, used to assign probes to hunters
        uint64 openedAt;
        uint64 revealAfter;
        string revealUri;
    }

    address public aggregator;
    uint64 public epochCount;
    mapping(uint64 => Epoch) private _epochs;

    event AggregatorSet(address aggregator);
    event EpochOpened(uint64 indexed epochId, bytes32 probeSetHash, bytes32 seed, uint64 revealAfter);
    event ProbeSetRevealed(uint64 indexed epochId, string uri);

    error OnlyAggregator();
    error BadInput();
    error UnknownEpoch();
    error TooEarly();
    error AlreadyRevealed();

    constructor(address owner_, address aggregator_) Ownable(owner_) {
        if (aggregator_ == address(0)) revert BadInput();
        aggregator = aggregator_;
        emit AggregatorSet(aggregator_);
    }

    modifier onlyAggregator() {
        if (msg.sender != aggregator) revert OnlyAggregator();
        _;
    }

    function setAggregator(address aggregator_) external onlyOwner {
        if (aggregator_ == address(0)) revert BadInput();
        aggregator = aggregator_;
        emit AggregatorSet(aggregator_);
    }

    function openEpoch(bytes32 probeSetHash, uint64 revealAfter) external onlyAggregator returns (uint64 epochId) {
        if (probeSetHash == bytes32(0) || revealAfter <= block.timestamp) revert BadInput();
        epochId = ++epochCount;
        bytes32 seed = keccak256(abi.encode(blockhash(block.number - 1), probeSetHash, epochId, block.prevrandao));
        _epochs[epochId] = Epoch(probeSetHash, seed, uint64(block.timestamp), revealAfter, "");
        emit EpochOpened(epochId, probeSetHash, seed, revealAfter);
    }

    function revealProbeSet(uint64 epochId, string calldata uri) external onlyAggregator {
        if (!exists(epochId)) revert UnknownEpoch();
        Epoch storage e = _epochs[epochId];
        if (block.timestamp < e.revealAfter) revert TooEarly();
        if (bytes(e.revealUri).length != 0) revert AlreadyRevealed();
        if (bytes(uri).length == 0) revert BadInput();
        e.revealUri = uri;
        emit ProbeSetRevealed(epochId, uri);
    }

    function exists(uint64 epochId) public view returns (bool) {
        return epochId != 0 && epochId <= epochCount;
    }

    function epoch(uint64 epochId) external view returns (Epoch memory) {
        if (!exists(epochId)) revert UnknownEpoch();
        return _epochs[epochId];
    }
}
