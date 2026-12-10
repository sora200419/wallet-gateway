// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

// Test contracts for module C (swap quotes) only: anyone can mint. They stand in for real tokens and for
// the aggregator's router on anvil, so the simulation runs real approve / transferFrom calls.

/// ERC-20 with approve and transferFrom.
contract ApprovableToken {
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function approve(address spender, uint256 value) public virtual returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        require(allowance[from][msg.sender] >= value, "allowance");
        allowance[from][msg.sender] -= value;
        _move(from, to, value);
        return true;
    }

    function _move(address from, address to, uint256 value) internal {
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

/// Like USDT on Ethereum: an allowance can only be changed from zero, so a non-zero allowance must be set
/// to 0 before it can be set to another non-zero value.
contract ResetFirstToken is ApprovableToken {
    function approve(address spender, uint256 value) public override returns (bool) {
        require(value == 0 || allowance[msg.sender][spender] == 0, "reset allowance to 0 first");
        return super.approve(spender, value);
    }
}

/// Stands in for the aggregator's router. `swap` takes `amountIn` of `tokenIn` from the caller and mints
/// `amountOut` of `tokenOut` to `recipient`. A malicious quote is the same router called with other
/// arguments (another recipient, a smaller amountOut) or `swapAndTake`, which also pulls a second token.
contract FakeRouter {
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, address recipient) external {
        require(ApprovableToken(tokenIn).transferFrom(msg.sender, address(this), amountIn), "pull");
        ApprovableToken(tokenOut).mint(recipient, amountOut);
    }

    function swapAndTake(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        address extraToken,
        uint256 extraAmount
    ) external {
        require(ApprovableToken(tokenIn).transferFrom(msg.sender, address(this), amountIn), "pull");
        require(ApprovableToken(extraToken).transferFrom(msg.sender, address(this), extraAmount), "pull extra");
        ApprovableToken(tokenOut).mint(msg.sender, amountOut);
    }

    function broken() external pure {
        revert("router reverted");
    }
}

/// The approval address of an aggregator whose router does not pull tokens itself (as LI.FI's ERC20Proxy):
/// users approve this contract, and the router asks it to pull. Test only: anyone may call `pull`.
contract FakeSpender {
    function pull(address token, address from, address to, uint256 amount) external {
        require(ApprovableToken(token).transferFrom(from, to, amount), "pull");
    }
}

/// A router that takes the input through `FakeSpender`, so the router and the spender are different
/// addresses: the tests can tell which one an approve, an allowance read or the swap is sent to.
contract SpenderRouter {
    FakeSpender public immutable spender;

    constructor(FakeSpender spender_) {
        spender = spender_;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, address recipient) external {
        spender.pull(tokenIn, msg.sender, address(this), amountIn);
        ApprovableToken(tokenOut).mint(recipient, amountOut);
    }
}
