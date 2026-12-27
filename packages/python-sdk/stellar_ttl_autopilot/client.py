"""Synchronous Python client for the stellar-ttl-autopilot REST API."""

from __future__ import annotations

from typing import Any

import httpx


class StellarTtlAutopilotClient:
    """Client for managing Soroban TTL policies, watchlists, checks, and tx builders."""

    def __init__(
        self,
        base_url: str = "http://localhost:3010",
        api_key: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if api_key:
            headers["x-api-key"] = api_key
        self._client = httpx.Client(
            base_url=base_url.rstrip("/"),
            timeout=timeout,
            headers=headers,
        )

    def __enter__(self) -> StellarTtlAutopilotClient:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        self._client.close()

    def _unwrap(self, resp: httpx.Response) -> Any:
        resp.raise_for_status()
        body = resp.json()
        if isinstance(body, dict) and "data" in body:
            return body["data"]
        return body

    def list_policies(self) -> list[dict[str, Any]]:
        return self._unwrap(self._client.get("/api/v1/policies"))  # type: ignore[no-any-return]

    def create_policy(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._unwrap(self._client.post("/api/v1/policies", json=payload))  # type: ignore[no-any-return]

    def list_targets(
        self,
        network: str | None = None,
        status: str | None = None,
    ) -> list[dict[str, Any]]:
        params: dict[str, str] = {}
        if network:
            params["network"] = network
        if status:
            params["status"] = status
        return self._unwrap(self._client.get("/api/v1/targets", params=params))  # type: ignore[no-any-return]

    def watch_contract(
        self,
        network: str,
        contract_id: str,
        label: str | None = None,
        policy_id: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "network": network,
            "kind": "contract_instance",
            "contractId": contract_id,
        }
        if label is not None:
            payload["label"] = label
        if policy_id is not None:
            payload["policyId"] = policy_id
        return self._unwrap(self._client.post("/api/v1/targets", json=payload))  # type: ignore[no-any-return]

    def run_checks(self, network: str | None = None) -> dict[str, Any]:
        payload = {"network": network} if network else {}
        return self._unwrap(self._client.post("/api/v1/checks/run", json=payload))  # type: ignore[no-any-return]

    def build_extend_tx(
        self,
        network: str,
        source_public_key: str,
        sequence: str,
        key_xdrs: list[str],
        extend_to_ledgers: int,
        fee_stroops: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "network": network,
            "sourcePublicKey": source_public_key,
            "sequence": sequence,
            "keyXdrs": key_xdrs,
            "extendToLedgers": extend_to_ledgers,
        }
        if fee_stroops is not None:
            payload["feeStroops"] = fee_stroops
        return self._unwrap(self._client.post("/api/v1/tx/build-extend", json=payload))  # type: ignore[no-any-return]
