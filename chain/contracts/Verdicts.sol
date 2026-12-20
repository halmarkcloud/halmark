// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

interface IEpochBook {
    function exists(uint64 epochId) external view returns (bool);
}

interface IProviderRegistry {
    function isRegistered(address provider, bytes32 modelId) external view returns (bool);
    function recordResult(address provider, bytes32 modelId, uint64 epochId, bool flagged) external;
    function clearFlag(address provider, bytes32 modelId) external;
    function slash(address provider, bytes32 modelId, uint16 bps) external returns (uint256);
}

/// @title Verdicts
/// @notice Each epoch's result per (provider, model) is posted here with a Merkle root over every raw
///         answer it used. A flag opens a 24h dispute window for the provider; afterwards anyone can
///         execute the slash. Half of every slash goes to that epoch's hunters (Merkle claim), the rest
///         to the treasury.
contract Verdicts is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant DISPUTE_WINDOW = 1 days;
    uint16 public constant SLASH_BPS = 2000;          // 20% of the stake
    uint16 public constant HUNTER_SHARE_BPS = 5000;   // 50% of the slash
    uint8 public constant MIN_HUNTERS_TO_FLAG = 3;
    uint32 public constant MIN_PROBES_TO_FLAG = 200;

    /// result states, in the order the engine reads them
    uint8 internal constant POSTED = 0;
    uint8 internal constant DISPUTED = 1;
    uint8 internal constant CLEARED = 2;
    uint8 internal constant DISPUTE_REJECTED = 3;
    uint8 internal constant SLASHED = 4;

    struct Result {
        uint64 epochId;
        address provider;
        bytes32 modelId;
        bytes32 dataRoot;
        uint32 nProbes;
        uint8 nHunters;
        int32 scoreE6;
        bool flagged;
        bool registered;
        uint64 postedAt;
        uint8 state;
        string evidenceUri;
    }

    IERC20 public immutable token;
    IProviderRegistry public immutable registry;
    IEpochBook public immutable epochs;
    address public aggregator;
    address public arbiter;
    address public treasury;

    uint256 public resultCount;
    mapping(uint256 => Result) private _results;
    mapping(bytes32 => bool) public posted;                            // keccak(epoch, provider, model)
    mapping(uint64 => uint256) public hunterPool;
    mapping(uint64 => uint256) public hunterPaid;
    mapping(uint64 => bytes32) public hunterRoot;
    mapping(uint64 => mapping(address => uint256)) public claimed;

    event RolesSet(address aggregator, address arbiter, address treasury);
    event ResultPosted(uint256 indexed resultId, uint64 indexed epochId, address indexed provider, bytes32 modelId, bytes32 dataRoot,
        uint32 nProbes, uint8 nHunters, int32 scoreE6, bool flagged, bool registered);
    event Disputed(uint256 indexed resultId, string evidenceUri);
    event Resolved(uint256 indexed resultId, bool upheld);
    event SlashExecuted(uint256 indexed resultId, uint256 amount, uint256 toHunters, uint256 toTreasury);
    event HunterRootSet(uint64 indexed epochId, bytes32 root);
    event Claimed(uint64 indexed epochId, address indexed hunter, uint256 amount);

    error OnlyAggregator();
    error OnlyArbiter();
    error OnlyProvider();
    error BadInput();
    error UnknownEpoch();
    error AlreadyPosted();
    error NotEnoughEvidence();
    error NotFlagged();
    error NotRegistered();
    error WrongState();
    error WindowOpen();
    error WindowClosed();
    error BadProof();
    error NothingToClaim();
    error PoolExceeded();

    constructor(address token_, address registry_, address epochs_, address owner_, address aggregator_, address arbiter_, address treasury_)
        Ownable(owner_)
    {
        if (token_ == address(0) || registry_ == address(0) || epochs_ == address(0)) revert BadInput();
        token = IERC20(token_);
        registry = IProviderRegistry(registry_);
        epochs = IEpochBook(epochs_);
        _setRoles(aggregator_, arbiter_, treasury_);
    }

    modifier onlyAggregator() {
        if (msg.sender != aggregator) revert OnlyAggregator();
        _;
    }

    function setRoles(address aggregator_, address arbiter_, address treasury_) external onlyOwner {
        _setRoles(aggregator_, arbiter_, treasury_);
    }

    function _setRoles(address aggregator_, address arbiter_, address treasury_) internal {
        if (aggregator_ == address(0) || arbiter_ == address(0) || treasury_ == address(0)) revert BadInput();
        aggregator = aggregator_;
        arbiter = arbiter_;
        treasury = treasury_;
        emit RolesSet(aggregator_, arbiter_, treasury_);
    }

    // ---------------------------------------------------------------- results

    function postResult(uint64 epochId, address provider, bytes32 modelId, bytes32 dataRoot, uint32 nProbes, uint8 nHunters, int32 scoreE6, bool flagged)
        external
        onlyAggregator
        returns (uint256 resultId)
    {
        if (!epochs.exists(epochId)) revert UnknownEpoch();
        if (provider == address(0) || dataRoot == bytes32(0) || nProbes == 0) revert BadInput();
        bytes32 key = keccak256(abi.encode(epochId, provider, modelId));
        if (posted[key]) revert AlreadyPosted();
        if (flagged && (nProbes < MIN_PROBES_TO_FLAG || nHunters < MIN_HUNTERS_TO_FLAG)) revert NotEnoughEvidence();
        posted[key] = true;

        bool registered = registry.isRegistered(provider, modelId);
        if (registered) registry.recordResult(provider, modelId, epochId, flagged);

        resultId = ++resultCount;
        _results[resultId] = Result(epochId, provider, modelId, dataRoot, nProbes, nHunters, scoreE6, flagged, registered,
            uint64(block.timestamp), POSTED, "");
        emit ResultPosted(resultId, epochId, provider, modelId, dataRoot, nProbes, nHunters, scoreE6, flagged, registered);
    }

    /// @notice The flagged provider contests the result within 24h, with a link to its evidence.
    function dispute(uint256 resultId, string calldata evidenceUri) external {
        Result storage r = _get(resultId);
        if (!r.flagged) revert NotFlagged();
        if (!r.registered) revert NotRegistered();
        if (msg.sender != r.provider) revert OnlyProvider();
        if (r.state != POSTED) revert WrongState();
        if (block.timestamp > r.postedAt + DISPUTE_WINDOW) revert WindowClosed();
        if (bytes(evidenceUri).length == 0) revert BadInput();
        r.state = DISPUTED;
        r.evidenceUri = evidenceUri;
        emit Disputed(resultId, evidenceUri);
    }

    /// @notice The arbiter decides a dispute. upheld = the provider was right, the flag is lifted.
    function resolve(uint256 resultId, bool upheld) external {
        if (msg.sender != arbiter) revert OnlyArbiter();
        Result storage r = _get(resultId);
        if (r.state != DISPUTED) revert WrongState();
        if (upheld) {
            r.state = CLEARED;
            registry.clearFlag(r.provider, r.modelId);
        } else {
            r.state = DISPUTE_REJECTED;
        }
        emit Resolved(resultId, upheld);
    }

    /// @notice Anyone can execute a slash after the window closed without a dispute, or after a rejected dispute.
    function slash(uint256 resultId) external nonReentrant {
        Result storage r = _get(resultId);
        if (!r.flagged) revert NotFlagged();
        if (!r.registered) revert NotRegistered();
        if (r.state == POSTED) {
            if (block.timestamp <= r.postedAt + DISPUTE_WINDOW) revert WindowOpen();
        } else if (r.state != DISPUTE_REJECTED) {
            revert WrongState();
        }
        r.state = SLASHED;
        uint256 amount = registry.slash(r.provider, r.modelId, SLASH_BPS);
        uint256 toHunters = (amount * HUNTER_SHARE_BPS) / 10_000;
        uint256 toTreasury = amount - toHunters;
        hunterPool[r.epochId] += toHunters;
        if (toTreasury > 0) token.safeTransfer(treasury, toTreasury);
        emit SlashExecuted(resultId, amount, toHunters, toTreasury);
    }

    // ---------------------------------------------------------------- hunters

    /// @notice Root of an OpenZeppelin StandardMerkleTree over (address, cumulativeAmount) for the epoch.
    ///         Amounts are cumulative, so the root can be replaced after a later slash in the same epoch.
    function setHunterRoot(uint64 epochId, bytes32 root) external onlyAggregator {
        if (!epochs.exists(epochId) || root == bytes32(0)) revert BadInput();
        hunterRoot[epochId] = root;
        emit HunterRootSet(epochId, root);
    }

    function claim(uint64 epochId, uint256 cumulativeAmount, bytes32[] calldata proof) external nonReentrant {
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(msg.sender, cumulativeAmount))));
        if (!MerkleProof.verifyCalldata(proof, hunterRoot[epochId], leaf)) revert BadProof();
        uint256 already = claimed[epochId][msg.sender];
        if (cumulativeAmount <= already) revert NothingToClaim();
        uint256 owed = cumulativeAmount - already;
        if (hunterPaid[epochId] + owed > hunterPool[epochId]) revert PoolExceeded();
        claimed[epochId][msg.sender] = cumulativeAmount;
        hunterPaid[epochId] += owed;
        token.safeTransfer(msg.sender, owed);
        emit Claimed(epochId, msg.sender, owed);
    }

    // ---------------------------------------------------------------- reads

    function result(uint256 resultId) external view returns (Result memory) {
        return _get(resultId);
    }

    function _get(uint256 resultId) internal view returns (Result storage r) {
        if (resultId == 0 || resultId > resultCount) revert BadInput();
        return _results[resultId];
    }
}
