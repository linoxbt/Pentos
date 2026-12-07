//! M0 smoke test (spec section 20, step 3): build with the optimizer, upload,
//! instantiate and execute once on mechain_400-1 before touching the real contract.

use cosmwasm_schema::{cw_serde, QueryResponses};
#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{to_json_binary, Binary, Deps, DepsMut, Env, MessageInfo, Response, StdResult};
use cw_storage_plus::Item;

const COUNT: Item<u64> = Item::new("count");

#[cw_serde]
pub struct InstantiateMsg {
    pub count: u64,
}

#[cw_serde]
pub enum ExecuteMsg {
    Increment {},
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(CountResponse)]
    GetCount {},
}

#[cw_serde]
pub struct CountResponse {
    pub count: u64,
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn instantiate(deps: DepsMut, _env: Env, _info: MessageInfo, msg: InstantiateMsg) -> StdResult<Response> {
    COUNT.save(deps.storage, &msg.count)?;
    Ok(Response::new().add_attribute("action", "instantiate"))
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn execute(deps: DepsMut, _env: Env, _info: MessageInfo, msg: ExecuteMsg) -> StdResult<Response> {
    match msg {
        ExecuteMsg::Increment {} => {
            let count = COUNT.update(deps.storage, |c| -> StdResult<u64> { Ok(c.saturating_add(1)) })?;
            Ok(Response::new()
                .add_attribute("action", "increment")
                .add_attribute("count", count.to_string()))
        }
    }
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> StdResult<Binary> {
    match msg {
        QueryMsg::GetCount {} => to_json_binary(&CountResponse {
            count: COUNT.load(deps.storage)?,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cosmwasm_std::from_json;
    use cosmwasm_std::testing::{mock_dependencies, mock_env, mock_info};

    #[test]
    fn increments() {
        let mut deps = mock_dependencies();
        instantiate(deps.as_mut(), mock_env(), mock_info("me1x", &[]), InstantiateMsg { count: 7 }).unwrap();
        execute(deps.as_mut(), mock_env(), mock_info("me1x", &[]), ExecuteMsg::Increment {}).unwrap();
        let res: CountResponse = from_json(query(deps.as_ref(), mock_env(), QueryMsg::GetCount {}).unwrap()).unwrap();
        assert_eq!(res.count, 8);
    }
}
