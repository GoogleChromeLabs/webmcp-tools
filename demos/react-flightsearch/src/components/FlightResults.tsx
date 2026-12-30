/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useLocation } from "react-router-dom";
import { useWebMCP } from "use-webmcp-tool";
import Header from "./Header";
import Toast from "./Toast";
import FilterPanel from "./FilterPanel";
import type { SearchParams } from "../App";
import FlightList from "./FlightList";
import AppliedFilters from "./AppliedFilters";
import type { Flight } from "../data/flights";
import { getFlights } from "../data/flightService";
import {
  listFlightsTool,
  setFiltersTool,
  resetFiltersTool,
  searchFlightsTool,
  setCurrentFlights,
} from "../webmcp";
import "../App.css";

interface Filters {
  stops: number[];
  airlines: string[];
  origins: string[];
  destinations: string[];
  minPrice: number;
  maxPrice: number;
  departureTime: number[];
  arrivalTime: number[];
  flightIds: number[];
}

interface FlightResultsProps {
  searchParams: SearchParams;
  setSearchParams: (params: Partial<SearchParams>) => void;
}

export default function FlightResults({
  searchParams,
  setSearchParams,
}: FlightResultsProps) {
  useWebMCP(listFlightsTool);
  useWebMCP(setFiltersTool);
  useWebMCP(resetFiltersTool);
  useWebMCP(searchFlightsTool);

  const routeFlights = useMemo(
    () => getFlights(searchParams.origin, searchParams.destination),
    [searchParams.origin, searchParams.destination],
  );

  const maxPriceBound = useMemo(
    () => Math.max(...routeFlights.map((f) => f.price), 1000),
    [routeFlights],
  );

  // Keep a ref so the tool event handlers (registered once) always see the
  // current max price without needing to re-register on every route change.
  const maxPriceBoundRef = useRef(maxPriceBound);
  useEffect(() => {
    maxPriceBoundRef.current = maxPriceBound;
  }, [maxPriceBound]);

  const [filteredFlights, setFilteredFlights] = useState<Flight[]>(routeFlights);
  const [toastMessage, setToastMessage] = useState("");
  const [filters, setFilters] = useState<Filters>({
    stops: [],
    airlines: [],
    origins: [],
    destinations: [],
    minPrice: 0,
    maxPrice: maxPriceBound,
    departureTime: [0, 1439],
    arrivalTime: [0, 1439],
    flightIds: [],
  });
  const [completedRequestId, setCompletedRequestId] = useState<string | null>(
    null,
  );
  const location = useLocation();
  const handledNavRequestIdsRef = useRef<Set<string>>(new Set());
  const currentRouteKey = `${searchParams.origin}->${searchParams.destination}`;
  const [committedRouteKey, setCommittedRouteKey] =
    useState<string>("");
  // A `searchFlights` call that changes the route (or navigates from `/`) is only
  // complete once the flights for the new route have been filtered, committed to
  // React state, and painted.
  const pendingSearchRef = useRef<{
    requestId: string;
    origin: string;
    destination: string;
  } | null>(null);

  useEffect(() => {
    const navState = location.state as {
      pendingRequestId?: string;
      origin?: string;
      destination?: string;
    } | null;
    if (
      navState?.pendingRequestId &&
      !handledNavRequestIdsRef.current.has(navState.pendingRequestId)
    ) {
      handledNavRequestIdsRef.current.add(navState.pendingRequestId);
      pendingSearchRef.current = {
        requestId: navState.pendingRequestId,
        origin: navState.origin ?? searchParams.origin,
        destination: navState.destination ?? searchParams.destination,
      };
    }
  }, [location.state, searchParams.origin, searchParams.destination]);

  const handleFilterChange = useCallback((newFilters: Partial<Filters>) => {
    setFilters((prevFilters) => ({ ...prevFilters, ...newFilters }));
  }, []);

  // Reset filters when the searched route changes
  useEffect(() => {
    setFilters({
      stops: [],
      airlines: [],
      origins: [],
      destinations: [],
      minPrice: 0,
      maxPrice: maxPriceBound,
      departureTime: [0, 1439],
      arrivalTime: [0, 1439],
      flightIds: [],
    });
  }, [maxPriceBound]);

  useEffect(() => {
    let updatedFlights = [...routeFlights];

    if (filters.stops.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.stops.includes(flight.stops),
      );
    }

    if (filters.airlines.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.airlines.includes(flight.airlineCode),
      );
    }

    if (filters.origins.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.origins.includes(flight.origin),
      );
    }

    if (filters.destinations.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.destinations.includes(flight.destination),
      );
    }

    if (filters.flightIds.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.flightIds.includes(flight.id),
      );
    }

    updatedFlights = updatedFlights.filter(
      (flight) =>
        flight.price >= filters.minPrice && flight.price <= filters.maxPrice,
    );

    const departureTimeInMinutes = (time: string) => {
      const [hours, minutes] = time.split(":").map(Number);
      return hours * 60 + minutes;
    };

    updatedFlights = updatedFlights.filter(
      (flight) =>
        departureTimeInMinutes(flight.departureTime) >=
          filters.departureTime[0] &&
        departureTimeInMinutes(flight.departureTime) <=
          filters.departureTime[1],
    );

    updatedFlights = updatedFlights.filter(
      (flight) =>
        departureTimeInMinutes(flight.arrivalTime) >= filters.arrivalTime[0] &&
        departureTimeInMinutes(flight.arrivalTime) <= filters.arrivalTime[1],
    );

    setFilteredFlights(updatedFlights);
    setCurrentFlights(updatedFlights);
    setCommittedRouteKey(currentRouteKey);
  }, [routeFlights, filters, currentRouteKey]);

  // Complete a pending `searchFlights` request only after `filteredFlights`
  // and `committedRouteKey` for the new route have committed to React state.
  useEffect(() => {
    const pending = pendingSearchRef.current;
    if (
      pending &&
      committedRouteKey === `${pending.origin}->${pending.destination}`
    ) {
      pendingSearchRef.current = null;
      setCompletedRequestId(pending.requestId);
    }
  }, [committedRouteKey, filteredFlights]);

  useEffect(() => {
    if (!completedRequestId) return;
    const reqId = completedRequestId;
    setCompletedRequestId(null);
    let dispatched = false;
    const finish = () => {
      if (dispatched) return;
      dispatched = true;
      window.dispatchEvent(new CustomEvent(`tool-completion-${reqId}`));
    };
    if (typeof requestAnimationFrame === "function") {
      const fallback = setTimeout(finish, 100);
      requestAnimationFrame(() => {
        clearTimeout(fallback);
        finish();
      });
    } else {
      finish();
    }
  }, [completedRequestId]);

  useEffect(() => {
    const handleSetFilters = (event: CustomEvent) => {
      const defaultFilters = {
        stops: [],
        airlines: [],
        origins: [],
        destinations: [],
        minPrice: 0,
        maxPrice: maxPriceBoundRef.current,
        departureTime: [0, 1439],
        arrivalTime: [0, 1439],
        flightIds: [],
      };

      const { requestId, ...filterData } = event.detail;
      handleFilterChange({ ...defaultFilters, ...filterData });

      if (requestId) {
        setCompletedRequestId(requestId);
      }
      setToastMessage("The filter settings were updated by an AI agent");
    };

    const handleResetFilters = (event: CustomEvent) => {
      const defaultFilters = {
        stops: [],
        airlines: [],
        origins: [],
        destinations: [],
        minPrice: 0,
        maxPrice: maxPriceBoundRef.current,
        departureTime: [0, 1439],
        arrivalTime: [0, 1439],
        flightIds: [],
      };

      const { requestId } = event.detail || {};
      handleFilterChange(defaultFilters);

      if (requestId) {
        setCompletedRequestId(requestId);
      }
      setToastMessage("The filter settings were updated by an AI agent");
    };

    const handleSearchFlights = (
      event: CustomEvent<SearchParams & { requestId?: string }>,
    ) => {
      const { requestId, ...params } = event.detail;
      const routeChanged =
        params.origin !== searchParams.origin ||
        params.destination !== searchParams.destination;

      if (requestId && routeChanged) {
        // Completed by the effect above once the new route's flights are applied.
        pendingSearchRef.current = {
          requestId,
          origin: params.origin,
          destination: params.destination,
        };
      }
      setSearchParams(params);

      if (requestId && !routeChanged) {
        // Same route (only dates or passengers changed): clear any stale pending
        // route-change search and complete immediately.
        pendingSearchRef.current = null;
        setCompletedRequestId(requestId);
      }
    };

    window.addEventListener("setFilters", handleSetFilters as EventListener);
    window.addEventListener("resetFilters", handleResetFilters as EventListener);
    window.addEventListener(
      "searchFlights",
      handleSearchFlights as EventListener,
    );

    return () => {
      window.removeEventListener(
        "setFilters",
        handleSetFilters as EventListener,
      );
      window.removeEventListener(
        "resetFilters",
        handleResetFilters as EventListener,
      );
      window.removeEventListener(
        "searchFlights",
        handleSearchFlights as EventListener,
      );
    };
  }, [
    handleFilterChange,
    setSearchParams,
    searchParams.origin,
    searchParams.destination,
  ]);

  return (
    <div className="app">
      {toastMessage && (
        <Toast message={toastMessage} onClose={() => setToastMessage("")} />
      )}
      <Header searchParams={searchParams} />
      <main className="app-main">
        <FilterPanel
          flights={routeFlights}
          maxPriceBound={maxPriceBound}
          filters={filters}
          onFilterChange={handleFilterChange}
        />
        <div className="results-container">
          <AppliedFilters
            filters={filters}
            maxPriceBound={maxPriceBound}
            onFilterChange={handleFilterChange}
          />
          <FlightList
            flights={filteredFlights}
            tripType={searchParams.tripType}
            origin={searchParams.origin}
            destination={searchParams.destination}
          />
        </div>
      </main>
    </div>
  );
}
