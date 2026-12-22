"""The API, one module per part of Penny. Each has a `router` that main.py includes."""
from . import (
               accounts,
               bank,
               budget,
               categories,
               data,
               devices,
               guide,
               imports,
               merchants,
               spending,
               subscriptions,
               transactions,
               updates,
)

ROUTERS = [m.router for m in (bank, devices, guide, updates, data, accounts, categories, spending, budget, transactions, merchants,
                              subscriptions, imports)]
